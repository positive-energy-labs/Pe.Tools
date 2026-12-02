import {
  readingKey,
  READING_MAX_FRAME_BYTES,
  StageAssetJson,
  type ReadingFrame,
  type ReadingRequest,
} from "@pe/agent-contracts";
import { Effect, Schema, type SchemaAST } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { InvalidRead } from "@pe/host-internal/read-errors";
import {
  Lanes,
  CancelInput,
  CancelOutcome,
  ComposerCommands,
  ForkInput,
  ForkOutcome,
  Item,
  OrganizeInput,
  OrganizeOutcome,
  SendInput,
  SendOutcome,
  SessionItemsPage,
  isActiveRun,
  SessionItemUpdate,
  SessionPagesUpdate,
  SessionRef,
  SessionRow,
  SessionView,
  PageCard,
  type RunRef,
  SetModelInput,
  SetModelOutcome,
  StageAssetOutcome,
} from "@pe/agent-contracts/pea-session";
import type { SessionEnginePort } from "./background.ts";
import { chatCards, runKey, type PageCardSource } from "../page-cards.ts";

const encodeRoster = Schema.encodeSync(Schema.Array(SessionRow));
const encodeView = Schema.encodeSync(SessionView);
const encodeItem = Schema.encodeSync(SessionItemUpdate);
const encodePages = Schema.encodeSync(SessionPagesUpdate);
const encodeTranscriptItem = Schema.encodeSync(Item);
const encodeItemsPage = Schema.encodeSync(SessionItemsPage);
const encodeCards = Schema.encodeSync(Schema.Array(PageCard));
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

type CardsOf = (run: RunRef) => readonly PageCard[];
const noCards: CardsOf = () => [];

/**
 * The newest items that fit the budget, with the Page cards of the runs they belong to. A run's
 * cards count against the budget where its newest item does, so a page never outgrows its frame.
 */
function recentItems(
  items: SessionView["items"],
  end: number,
  budget: number,
  allowLarge = false,
  cardsOf = noCards,
) {
  let start = end;
  const runs: PageCard[][] = [];
  const seen = new Set<string>();
  while (start > 0) {
    const item = items[start - 1]!;
    const fresh = item.run && !seen.has(runKey(item.run)) ? cardsOf(item.run) : [];
    budget -=
      jsonBytes(encodeTranscriptItem(item)) +
      1 +
      (fresh.length ? jsonBytes(encodeCards(fresh)) : 0);
    if (budget < 0 && (start !== end || !allowLarge)) break;
    if (item.run) seen.add(runKey(item.run));
    if (fresh.length) runs.unshift([...fresh]);
    start--;
  }
  return { items: items.slice(start, end), olderItems: start, pages: runs.flat() };
}

/** Which runs a view shows, and which of them still run. */
function viewRuns(view: SessionView) {
  return {
    runs: new Set([
      ...view.runs.map(({ ref }) => runKey(ref)),
      ...view.items.flatMap((item) => (item.run ? [runKey(item.run)] : [])),
    ]),
    active: new Set(
      view.runs
        .filter(({ phase }) => phase === "queued" || isActiveRun(phase))
        .map(({ ref }) => runKey(ref)),
    ),
  };
}

/** A view's cards by run, counted over the whole chat. */
export function sessionCards(view: SessionView, cards: readonly PageCard[]): CardsOf {
  const { runs, active } = viewRuns(view);
  const byRun = chatCards(cards, runs, active);
  return (run) => byRun.get(runKey(run))?.cards ?? [];
}

export function readSessionItems(view: SessionView, before: string | null, cardsOf = noCards) {
  const end =
    before === null ? view.items.length : view.items.findIndex(({ ref }) => ref === before);
  if (end < 0)
    throw new InvalidRead({
      problem: "session.cursor",
      status: 409,
      message: "The transcript changed. Reopen it to load earlier messages.",
    });
  return encodeItemsPage(
    recentItems(view.items, end, READING_MAX_FRAME_BYTES - 1024, true, cardsOf),
  );
}

function sessionSnapshot(key: string, snapshot: SessionView, cardsOf = noCards) {
  const value = encodeView({ ...snapshot, items: [], pages: [] });
  const budget = READING_MAX_FRAME_BYTES - jsonBytes({ kind: "snapshot", key, value }) - 256;
  const recent = recentItems(snapshot.items, snapshot.items.length, budget, false, cardsOf);
  return { ...value, ...recent, pages: encodeCards(recent.pages) };
}
const encodeLanes = Schema.encodeSync(Lanes);
const encodeCommands = Schema.encodeSync(ComposerCommands);

export function observeEngine(
  engine:
    | Pick<
        SessionEnginePort,
        "observeSession" | "observeRoster" | "observeLanes" | "observeCommands"
      >
    | undefined,
  request: ReadingRequest,
  publish: (frame: ReadingFrame) => void,
  /** The action journal's Page cards: the transcript's only authority for them. */
  pageCards?: PageCardSource,
) {
  if (
    request.kind !== "agent-sessions" &&
    request.kind !== "agent-session" &&
    request.kind !== "agent-lanes" &&
    request.kind !== "agent-composer-commands"
  )
    return;
  const key = readingKey(request);
  if (!engine) {
    publish({ key, kind: "failure", error: "This surface has no attached session engine" });
    return () => {};
  }
  if (request.kind === "agent-sessions")
    return engine.observeRoster((result) =>
      publish(
        "error" in result
          ? { key, kind: "failure", error: result.error }
          : { key, kind: "snapshot", value: encodeRoster(result) },
      ),
    );
  if (request.kind === "agent-lanes")
    return engine.observeLanes((result) =>
      publish(
        "error" in result
          ? { key, kind: "failure", error: result.error }
          : { key, kind: "snapshot", value: encodeLanes(result) },
      ),
    );
  if (request.kind === "agent-composer-commands")
    return engine.observeCommands(request.lane, (result) =>
      publish(
        "error" in result
          ? { key, kind: "failure", error: result.error }
          : { key, kind: "snapshot", value: encodeCommands(result) },
      ),
    );
  // A run's cards join the transcript once the transcript shows that run (an inherited fork row
  // keeps its source run, so a fork shows the source's cards). The snapshot carries the cards of
  // the runs it sends; after it, a change goes out as that one run's cards, never the whole set.
  let cards: readonly PageCard[] = [];
  let runs = new Set<string>();
  let active = new Set<string>();
  /** Each run's cards as this reader last computed them, sent or not. */
  let known: Map<string, string> | undefined;
  const sendChanges = () => {
    if (!known) return;
    const now = chatCards(cards, runs, active);
    for (const run of new Set([...known.keys(), ...now.keys()])) {
      const group = now.get(run);
      const text = JSON.stringify(group ? encodeCards(group.cards) : []);
      if ((known.get(run) ?? "[]") === text) continue;
      known.set(run, text);
      const [thread, turn] = JSON.parse(run) as [string, string];
      const value = encodePages({
        kind: "pages",
        run: group?.run ?? { thread: SessionRef.make(thread), turn },
        pages: group?.cards ?? [],
      });
      const frame = { key, kind: "event", value } as const;
      publish(
        jsonBytes(frame) + 16 <= READING_MAX_FRAME_BYTES ? frame : { key, kind: "gap", dropped: 1 },
      );
    }
  };
  const releaseCards = pageCards?.((next) => {
    cards = next;
    sendChanges();
  });
  const releaseSession = engine.observeSession(request.session, (result) => {
    if ("error" in result) return publish({ key, kind: "failure", error: result.error });
    if ("missing" in result) return publish({ key, kind: "snapshot", value: null });
    if ("snapshot" in result) {
      ({ runs, active } = viewRuns(result.snapshot));
      const byRun = chatCards(cards, runs, active);
      known = new Map(
        [...byRun].map(([run, group]) => [run, JSON.stringify(encodeCards(group.cards))]),
      );
      return publish({
        key,
        kind: "snapshot",
        value: sessionSnapshot(key, result.snapshot, (run) => byRun.get(runKey(run))?.cards ?? []),
      });
    }
    const frame = { key, kind: "event", value: encodeItem(result) } as const;
    publish(
      jsonBytes(frame) + 16 <= READING_MAX_FRAME_BYTES ? frame : { key, kind: "gap", dropped: 1 },
    );
    const run = result.item.run && runKey(result.item.run);
    if (run && !runs.has(run)) {
      runs.add(run);
      sendChanges();
    }
  });
  return () => {
    releaseCards?.();
    releaseSession();
  };
}

const decodeBody = <A>(
  codec: Schema.ConstraintDecoder<A, never>,
  options?: SchemaAST.ParseOptions,
) =>
  HttpServerRequest.schemaBodyJson(codec, options).pipe(
    Effect.mapError(
      () =>
        new InvalidRead({
          problem: "session.input",
          status: 400,
          message: "Invalid session act input",
        }),
    ),
  );

export const sessionDoor = Effect.fn("T3Engine.sessionDoor")(function* (
  engine: SessionEnginePort | undefined,
  id: string,
) {
  if (!engine)
    return HttpServerResponse.jsonUnsafe({
      ok: false,
      refusal: "unavailable",
      detail: "This surface has no attached session engine",
    });
  switch (id) {
    case "agent-session.send": {
      const input = yield* decodeBody(SendInput, { onExcessProperty: "error" });
      const outcome = yield* engine.handle.send(input);
      return HttpServerResponse.jsonUnsafe(
        yield* Schema.encodeEffect(SendOutcome)(outcome).pipe(Effect.orDie),
      );
    }
    case "agent-session.cancel": {
      const input = yield* decodeBody(CancelInput);
      const outcome = yield* engine.handle.cancel(input);
      return HttpServerResponse.jsonUnsafe(
        yield* Schema.encodeEffect(CancelOutcome)(outcome).pipe(Effect.orDie),
      );
    }
    case "agent-session.fork": {
      const input = yield* decodeBody(ForkInput);
      const outcome = yield* engine.handle.fork(input);
      return HttpServerResponse.jsonUnsafe(
        yield* Schema.encodeEffect(ForkOutcome)(outcome).pipe(Effect.orDie),
      );
    }
    case "agent-session.set-model": {
      const input = yield* decodeBody(SetModelInput, { onExcessProperty: "error" });
      const outcome = yield* engine.handle.setModel(input);
      return HttpServerResponse.jsonUnsafe(
        yield* Schema.encodeEffect(SetModelOutcome)(outcome).pipe(Effect.orDie),
      );
    }
    case "agent-session.organize": {
      const input = yield* decodeBody(OrganizeInput);
      const outcome = yield* engine.handle.organize(input);
      return HttpServerResponse.jsonUnsafe(
        yield* Schema.encodeEffect(OrganizeOutcome)(outcome).pipe(Effect.orDie),
      );
    }
    case "agent-session.stage-asset": {
      const input = yield* decodeBody(StageAssetJson);
      const outcome = yield* engine.assets.stage(input);
      return HttpServerResponse.jsonUnsafe(
        yield* Schema.encodeEffect(StageAssetOutcome)(outcome).pipe(Effect.orDie),
      );
    }
    default:
      return yield* new InvalidRead({
        problem: "session.door",
        status: 404,
        message: "Unknown session act",
      });
  }
});
