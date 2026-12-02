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
  SessionRow,
  SessionView,
  PageRun,
  type PageCard,
  type PageStamp,
  type RunRef,
  SetModelInput,
  SetModelOutcome,
  StageAssetOutcome,
} from "@pe/agent-contracts/pea-session";
import type { SessionEnginePort } from "./background.ts";
import { invocationContext } from "@pe/runtime/context";
import { LocalBrowserSend } from "../run-registry.ts";
import { randomUUID } from "node:crypto";
import {
  chatCards,
  readPageCards,
  runKey,
  type PageCardSource,
  type RunCards,
} from "../page-cards.ts";
import type { ActionJournal } from "../action-journal.ts";

const encodeRoster = Schema.encodeSync(Schema.Array(SessionRow));
const encodeView = Schema.encodeSync(SessionView);
const encodeItem = Schema.encodeSync(SessionItemUpdate);
const encodePages = Schema.encodeSync(SessionPagesUpdate);
const encodeTranscriptItem = Schema.encodeSync(Item);
const encodeItemsPage = Schema.encodeSync(SessionItemsPage);
const encodeRun = Schema.encodeSync(PageRun);
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

type CardsOf = (run: RunRef) => PageRun | undefined;
type SessionResult = Parameters<Parameters<SessionEnginePort["observeSession"]>[1]>[0];
const noCards: CardsOf = () => undefined;

/**
 * Card stamps (`PageStamp`): one epoch per host start, and a sequence that grows on every card
 * update and every snapshot this host sends. A page of earlier messages carries the sequence as
 * it stands; an update after it takes a higher one, so a reader keeps whichever copy is newer.
 */
const PAGE_EPOCH = randomUUID();
let pageSeq = 0;
const stampNow = (): PageStamp => ({ epoch: PAGE_EPOCH, seq: pageSeq });
const nextStamp = (): PageStamp => ({ epoch: PAGE_EPOCH, seq: ++pageSeq });
const stamped =
  (byRun: ReadonlyMap<string, RunCards>, stamp: PageStamp): CardsOf =>
  (run) => {
    const group = byRun.get(runKey(run));
    return group && { ...group, stamp };
  };

/**
 * The newest items that fit the budget, with the Page cards of the runs they belong to. A run's
 * cards count against the budget where its newest item does, and a run carries at most
 * `PAGE_CARDS_PER_RUN` of them, so even the one item a page always admits stays bounded.
 */
function recentItems(
  items: SessionView["items"],
  end: number,
  budget: number,
  allowLarge = false,
  cardsOf = noCards,
) {
  let start = end;
  const pages: PageRun[] = [];
  const seen = new Set<string>();
  while (start > 0) {
    const item = items[start - 1]!;
    const fresh = item.run && !seen.has(runKey(item.run)) ? cardsOf(item.run) : undefined;
    budget -=
      jsonBytes(encodeTranscriptItem(item)) + 1 + (fresh ? jsonBytes(encodeRun(fresh)) + 1 : 0);
    if (budget < 0 && (start !== end || !allowLarge)) break;
    if (item.run) seen.add(runKey(item.run));
    if (fresh) pages.unshift(fresh);
    start--;
  }
  return { items: items.slice(start, end), olderItems: start, pages };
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

/** A view's cards by run, stamped as they stand now. */
export function sessionCards(view: SessionView, cards: readonly PageCard[]): CardsOf {
  const { runs, active } = viewRuns(view);
  return stamped(chatCards(cards, runs, active), stampNow());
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
  const page = recentItems(view.items, end, READING_MAX_FRAME_BYTES - 1024, true, cardsOf);
  return encodeItemsPage({ ...page, pageStamp: stampNow() });
}

/**
 * A page of earlier messages with its runs' Page cards, read from the journal on disk. A journal that
 * cannot be read answers a failure the transcript shows, never a request left waiting.
 */
export async function readSessionPage(
  view: SessionView,
  before: string | null,
  journal: Pick<ActionJournal, "readProjected">,
) {
  const cards = await readPageCards(journal).catch((error: unknown) => {
    throw new InvalidRead({
      problem: "session.pages",
      status: 503,
      message: `Earlier messages can't load: the host could not read its action journal (${error instanceof Error ? error.message : String(error)}).`,
    });
  });
  return readSessionItems(view, before, sessionCards(view, cards));
}

/**
 * A (re)subscribe's snapshot: the newest items with their runs' cards, under a fresh stamp that is
 * the floor for every run's card updates after it. Cards of runs it leaves out are not its to say;
 * a reader re-reads its earlier pages to bring them current.
 */
function sessionSnapshot(key: string, snapshot: SessionView, byRun: ReadonlyMap<string, RunCards>) {
  const pageStamp = nextStamp();
  const value = encodeView({ ...snapshot, items: [], pages: [], pageStamp });
  const budget = READING_MAX_FRAME_BYTES - jsonBytes({ kind: "snapshot", key, value }) - 256;
  const recent = recentItems(
    snapshot.items,
    snapshot.items.length,
    budget,
    false,
    stamped(byRun, pageStamp),
  );
  return { ...value, ...recent, pages: recent.pages.map((run) => encodeRun(run)) };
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
  // Nothing goes out before the journal first answers, so a snapshot never says a run has no cards
  // the journal holds; without a journal there is nothing to wait for.
  let cards: readonly PageCard[] | undefined = pageCards ? undefined : [];
  let waiting: SessionResult[] = [];
  let runs = new Set<string>();
  let active = new Set<string>();
  /** What each run shows as this reader last computed it, sent or not. */
  let known: Map<string, { run: RunRef; text: string }> | undefined;
  const shown = (group: RunCards) =>
    JSON.stringify(encodeRun({ ...group, stamp: { epoch: PAGE_EPOCH, seq: 0 } }));
  const remember = (byRun: ReadonlyMap<string, RunCards>) =>
    new Map([...byRun].map(([run, group]) => [run, { run: group.run, text: shown(group) }]));
  const sendChanges = (current: readonly PageCard[]) => {
    if (!known) return;
    const now = chatCards(current, runs, active);
    // A run whose last card left (a reloaded or cleared journal) is sent empty.
    const gone = [...known].flatMap(([run, held]): [string, RunCards][] =>
      now.has(run) ? [] : [[run, { run: held.run, cards: [], more: 0 }]],
    );
    for (const [run, group] of [...now, ...gone]) {
      const text = shown(group);
      if (known.get(run)?.text === text) continue;
      known.set(run, { run: group.run, text });
      const frame = {
        key,
        kind: "event",
        value: encodePages({ kind: "pages", ...group, stamp: nextStamp() }),
      } as const;
      publish(
        jsonBytes(frame) + 16 <= READING_MAX_FRAME_BYTES ? frame : { key, kind: "gap", dropped: 1 },
      );
    }
  };
  const observed = (result: SessionResult): void => {
    if (!cards) {
      // A snapshot, a failure or a missing session replaces all that came before it.
      waiting = "item" in result ? [...waiting, result] : [result];
      return;
    }
    if ("error" in result) return publish({ key, kind: "failure", error: result.error });
    if ("missing" in result) return publish({ key, kind: "snapshot", value: null });
    if ("snapshot" in result) {
      ({ runs, active } = viewRuns(result.snapshot));
      const byRun = chatCards(cards, runs, active);
      known = remember(byRun);
      return publish({
        key,
        kind: "snapshot",
        value: sessionSnapshot(key, result.snapshot, byRun),
      });
    }
    const frame = { key, kind: "event", value: encodeItem(result) } as const;
    publish(
      jsonBytes(frame) + 16 <= READING_MAX_FRAME_BYTES ? frame : { key, kind: "gap", dropped: 1 },
    );
    const run = result.item.run && runKey(result.item.run);
    if (run && !runs.has(run)) {
      runs.add(run);
      sendChanges(cards);
    }
  };
  const releaseCards = pageCards?.((next) => {
    const answered = cards !== undefined;
    cards = next;
    if (answered) return sendChanges(next);
    for (const result of waiting.splice(0)) observed(result);
  });
  const releaseSession = engine.observeSession(request.session, observed);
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
      const context = invocationContext();
      const local =
        context?.principal?.kind === "local" &&
        !context.device &&
        context.caller?.kind === "human" &&
        context.caller.via === "local";
      const input = yield* decodeBody(SendInput, { onExcessProperty: "error" });
      const outcome = yield* engine.handle
        .send(input)
        .pipe(Effect.provideService(LocalBrowserSend, local ? {} : undefined));
      return HttpServerResponse.jsonUnsafe(
        yield* Schema.encodeEffect(SendOutcome)(outcome).pipe(Effect.orDie),
      );
    }
    case "agent-session.cancel": {
      const input = yield* decodeBody(CancelInput, { onExcessProperty: "error" });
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
