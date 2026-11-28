import {
  readingKey,
  StageAssetJson,
  type ReadingFrame,
  type ReadingRequest,
} from "@pe/agent-contracts";
import { Effect, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { InvalidRead } from "@pe/host-internal/read-errors";
import {
  AgentModels,
  CancelInput,
  CancelOutcome,
  ComposerCommands,
  EditQueuedInput,
  ForkInput,
  ForkOutcome,
  OrganizeInput,
  OrganizeOutcome,
  PromoteQueuedInput,
  QueueOutcome,
  SendInput,
  SendOutcome,
  SessionItemUpdate,
  SessionRow,
  SessionView,
  SetModelInput,
  SetModelOutcome,
  StageAssetOutcome,
} from "@pe/agent-contracts/pea-session";
import type { SessionEnginePort } from "./background.ts";

const encodeRoster = Schema.encodeSync(Schema.Array(SessionRow));
const encodeView = Schema.encodeSync(SessionView);
const encodeItem = Schema.encodeSync(SessionItemUpdate);
const encodeModels = Schema.encodeSync(AgentModels);
const encodeCommands = Schema.encodeSync(ComposerCommands);

export function observeEngine(
  engine: SessionEnginePort | undefined,
  request: ReadingRequest,
  publish: (frame: ReadingFrame) => void,
) {
  if (
    request.kind !== "agent-sessions" &&
    request.kind !== "agent-session" &&
    request.kind !== "agent-models" &&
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
  if (request.kind === "agent-models")
    return engine.observeModels((result) =>
      publish(
        "error" in result
          ? { key, kind: "failure", error: result.error }
          : { key, kind: "snapshot", value: encodeModels(result) },
      ),
    );
  if (request.kind === "agent-composer-commands")
    return engine.observeCommands(request.instanceId, (result) =>
      publish(
        "error" in result
          ? { key, kind: "failure", error: result.error }
          : { key, kind: "snapshot", value: encodeCommands(result) },
      ),
    );
  return engine.observeSession(request.session, (result) => {
    if ("error" in result) return publish({ key, kind: "failure", error: result.error });
    if ("snapshot" in result)
      return publish({ key, kind: "snapshot", value: encodeView(result.snapshot) });
    return publish({ key, kind: "event", value: encodeItem(result) });
  });
}

const decodeBody = <A>(codec: Schema.ConstraintDecoder<A, never>) =>
  HttpServerRequest.schemaBodyJson(codec).pipe(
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
      const input = yield* decodeBody(SendInput);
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
      const input = yield* decodeBody(SetModelInput);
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
    case "agent-session.edit-queued": {
      const input = yield* decodeBody(EditQueuedInput);
      const outcome = yield* engine.handle.editQueued(input);
      return HttpServerResponse.jsonUnsafe(
        yield* Schema.encodeEffect(QueueOutcome)(outcome).pipe(Effect.orDie),
      );
    }
    case "agent-session.promote-queued": {
      const input = yield* decodeBody(PromoteQueuedInput);
      const outcome = yield* engine.handle.promoteQueued(input);
      return HttpServerResponse.jsonUnsafe(
        yield* Schema.encodeEffect(QueueOutcome)(outcome).pipe(Effect.orDie),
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
