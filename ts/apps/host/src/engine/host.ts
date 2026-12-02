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
  SessionItemUpdate,
  SessionRow,
  SessionView,
  SetModelInput,
  SetModelOutcome,
  StageAssetOutcome,
} from "@pe/agent-contracts/pea-session";
import type { SessionEnginePort } from "./background.ts";
import { invocationContext } from "@pe/runtime/context";
import { LocalBrowserSend } from "../run-registry.ts";

const encodeRoster = Schema.encodeSync(Schema.Array(SessionRow));
const encodeView = Schema.encodeSync(SessionView);
const encodeItem = Schema.encodeSync(SessionItemUpdate);
const encodeTranscriptItem = Schema.encodeSync(Item);
const encodeItemsPage = Schema.encodeSync(SessionItemsPage);
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function recentItems(items: SessionView["items"], end: number, budget: number, allowLarge = false) {
  let start = end;
  while (start > 0) {
    budget -= jsonBytes(encodeTranscriptItem(items[start - 1]!)) + 1;
    if (budget < 0 && (start !== end || !allowLarge)) break;
    start--;
  }
  return { items: items.slice(start, end), olderItems: start };
}

export function readSessionItems(view: SessionView, before: string | null) {
  const end =
    before === null ? view.items.length : view.items.findIndex(({ ref }) => ref === before);
  if (end < 0)
    throw new InvalidRead({
      problem: "session.cursor",
      status: 409,
      message: "The transcript changed. Reopen it to load earlier messages.",
    });
  return encodeItemsPage(recentItems(view.items, end, READING_MAX_FRAME_BYTES - 1024, true));
}

function sessionSnapshot(key: string, snapshot: SessionView) {
  const value = encodeView({ ...snapshot, items: [] });
  const budget = READING_MAX_FRAME_BYTES - jsonBytes({ kind: "snapshot", key, value }) - 256;
  return { ...value, ...recentItems(snapshot.items, snapshot.items.length, budget) };
}
const encodeLanes = Schema.encodeSync(Lanes);
const encodeCommands = Schema.encodeSync(ComposerCommands);

export function observeEngine(
  engine: SessionEnginePort | undefined,
  request: ReadingRequest,
  publish: (frame: ReadingFrame) => void,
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
  return engine.observeSession(request.session, (result) => {
    if ("error" in result) return publish({ key, kind: "failure", error: result.error });
    if ("missing" in result) return publish({ key, kind: "snapshot", value: null });
    if ("snapshot" in result)
      return publish({ key, kind: "snapshot", value: sessionSnapshot(key, result.snapshot) });
    const frame = { key, kind: "event", value: encodeItem(result) } as const;
    return publish(
      jsonBytes(frame) + 16 <= READING_MAX_FRAME_BYTES ? frame : { key, kind: "gap", dropped: 1 },
    );
  });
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
