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
  isActiveRun,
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
  SessionItemUpdate,
  SessionRow,
  SessionView,
  SetModelInput,
  SetModelOutcome,
  StageAssetOutcome,
} from "@pe/agent-contracts/pea-session";
import type { SessionEnginePort } from "./background.ts";
import type { ActionJournal } from "../action-journal.ts";
import {
  readPageCards,
  runKey,
  withPage,
  type CallCards,
  type PageCardSource,
} from "../page-cards.ts";
import { invocationContext } from "@pe/runtime/context";
import { LocalBrowserSend } from "../run-registry.ts";

const encodeRoster = Schema.encodeSync(Schema.Array(SessionRow));
const encodeView = Schema.encodeSync(SessionView);
const encodeItem = Schema.encodeSync(SessionItemUpdate);
const encodeTranscriptItem = Schema.encodeSync(Item);
const encodeItemsPage = Schema.encodeSync(SessionItemsPage);
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

type SessionResult = Parameters<Parameters<SessionEnginePort["observeSession"]>[1]>[0];
const same = (item: Item) => item;

/** The newest items that fit the budget, each as `attach` shows it (a card counts where it rides). */
function recentItems(
  items: SessionView["items"],
  end: number,
  budget: number,
  allowLarge = false,
  attach = same,
) {
  const shown: Item[] = [];
  let start = end;
  while (start > 0) {
    const entry = items[start - 1];
    if (!entry) throw Error("Transcript page exceeds the available items.");
    const item = attach(entry);
    budget -= jsonBytes(encodeTranscriptItem(item)) + 1;
    if (budget < 0 && (start !== end || !allowLarge)) break;
    shown.unshift(item);
    start--;
  }
  return { items: shown, olderItems: start };
}

/** Runs still going: a publish still open in any other run is one the journal never settled. */
const activeRuns = (view: SessionView) =>
  new Set(
    view.runs
      .filter(({ phase }) => phase === "queued" || isActiveRun(phase))
      .map(({ ref }) => runKey(ref)),
  );

export function readSessionItems(
  view: SessionView,
  before: string | null,
  cards: CallCards = new Map(),
) {
  const end =
    before === null ? view.items.length : view.items.findIndex(({ ref }) => ref === before);
  if (end < 0)
    throw new InvalidRead({
      problem: "session.cursor",
      status: 409,
      message: "The transcript changed. Reopen it to load earlier messages.",
    });
  const active = activeRuns(view);
  return encodeItemsPage(
    recentItems(view.items, end, READING_MAX_FRAME_BYTES - 1024, true, (item) =>
      withPage(item, cards, active),
    ),
  );
}

/**
 * A page of earlier messages, each Page publish with its card read from the journal on disk. A
 * journal that cannot be read answers a failure the transcript shows, never a request left
 * waiting and never a card it cannot vouch for.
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
  return readSessionItems(view, before, cards);
}

function sessionSnapshot(key: string, snapshot: SessionView, attach = same) {
  const value = encodeView({ ...snapshot, items: [] });
  const budget = READING_MAX_FRAME_BYTES - jsonBytes({ kind: "snapshot", key, value }) - 256;
  return { ...value, ...recentItems(snapshot.items, snapshot.items.length, budget, false, attach) };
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
  // A Page publication's card rides on the tool item whose engine call made it, so it loads,
  // pages and reconnects with that item; a journal change goes out as the item again. Nothing goes
  // out before the journal first answers, so no item is sent without the card the journal holds.
  let journal: { cards: CallCards } | undefined = pageCards ? undefined : { cards: new Map() };
  let waiting: SessionResult[] = [];
  let active = new Set<string>();
  /** The tool items this reader holds live, each with the card it was last sent with. */
  const live = new Map<string, { item: Item; ordinal: number; page: string }>();
  const attach = (item: Item) => withPage(item, journal?.cards, active);
  const pageOf = (item: Item) => JSON.stringify(item.kind === "tool" ? (item.page ?? null) : null);
  const hold = (item: Item, ordinal: number, shown = attach(item)) => {
    if (item.kind === "tool" && item.engineCallId)
      live.set(item.ref, { item, ordinal, page: pageOf(shown) });
  };
  const send = (item: Item, ordinal: number) => {
    const shown = attach(item);
    hold(item, ordinal, shown);
    const frame = {
      key,
      kind: "event",
      value: encodeItem({ kind: "item", ordinal, item: shown }),
    } as const;
    publish(
      jsonBytes(frame) + 16 <= READING_MAX_FRAME_BYTES ? frame : { key, kind: "gap", dropped: 1 },
    );
  };
  const observed = (result: SessionResult): void => {
    if (!journal) {
      // A snapshot, a failure or a missing session replaces all that came before it.
      waiting = "item" in result ? [...waiting, result] : [result];
      return;
    }
    if ("error" in result) return publish({ key, kind: "failure", error: result.error });
    if ("missing" in result) return publish({ key, kind: "snapshot", value: null });
    if ("snapshot" in result) {
      active = activeRuns(result.snapshot);
      const value = sessionSnapshot(key, result.snapshot, attach);
      // A refresh inside this stream: the reader keeps the rows it was sent ahead of the new
      // window, so they stay live. Earlier pages it read apart from the stream are as of their own
      // read; the reader drops them when its stream opens again.
      const sent = new Map(live);
      live.clear();
      result.snapshot.items.forEach((item, ordinal) => {
        const held = sent.get(item.ref);
        if (ordinal >= value.olderItems) hold(item, ordinal);
        else if (held) live.set(item.ref, { ...held, item, ordinal });
      });
      return publish({ key, kind: "snapshot", value });
    }
    send(result.item, result.ordinal);
  };
  const releaseCards = pageCards?.((cards) => {
    const answered = journal !== undefined;
    journal = { cards };
    if (!answered) for (const result of waiting.splice(0)) observed(result);
    else
      for (const { item, ordinal, page } of [...live.values()])
        if (pageOf(attach(item)) !== page) send(item, ordinal);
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
