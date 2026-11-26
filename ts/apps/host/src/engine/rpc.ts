import { NodeSocket } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { LaunchReceipt, Project, Projection, ShellFrame, ThreadFrame } from "./wire.ts";

const sequence = Schema.optionalKey(Schema.Int);
const threadId = Schema.NonEmptyString;
const wireError = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Unknown),
});
const SettingsUpdate = Schema.Struct({
  patch: Schema.Record(Schema.String, Schema.Json),
  providerInstanceMutation: Schema.optionalKey(Schema.Json),
});
export class T3SettingsFailure extends Schema.TaggedError<T3SettingsFailure>()(
  "T3SettingsFailure",
  {
    operation: Schema.Literals(["get", "update"]),
  },
) {}
export interface T3SettingsClient {
  getSettings(): Effect.Effect<unknown, T3SettingsFailure>;
  updateSettings(input: {
    patch: unknown;
    providerInstanceMutation?: unknown;
  }): Effect.Effect<unknown, T3SettingsFailure>;
}
const rpcs = RpcGroup.make(
  Rpc.make("orchestration.subscribeShell", {
    payload: { afterSequence: sequence },
    success: ShellFrame,
    error: wireError,
    stream: true,
  }),
  Rpc.make("orchestration.subscribeThread", {
    payload: {
      threadId,
      afterSequence: sequence,
      requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
    },
    success: ThreadFrame,
    error: wireError,
    stream: true,
  }),
  Rpc.make("orchestration.getThreadProjection", {
    payload: { threadId },
    success: Projection,
    error: wireError,
  }),
  Rpc.make("orchestration.dispatchCommand", {
    payload: Schema.Json,
    success: Schema.Struct({ sequence: Schema.Int }),
    error: wireError,
  }),
  Rpc.make("orchestration.launchThread", {
    payload: Schema.Json,
    success: LaunchReceipt,
    error: wireError,
  }),
  Rpc.make("projects.mutate", {
    payload: Schema.Json,
    success: Project,
    error: wireError,
  }),
  Rpc.make("server.getSettings", {
    payload: {},
    success: Schema.Unknown,
    error: wireError,
  }),
  Rpc.make("server.updateSettings", {
    payload: SettingsUpdate,
    success: Schema.Unknown,
    error: wireError,
  }),
);

export const connectT3 = Effect.fn("T3Rpc.connect")(function* (
  sidecar: { origin: string; bearer: string },
  recordFrame?: (frame: string) => void,
) {
  const socket = yield* Socket.makeWebSocket(
    `${sidecar.origin.replace(/^http:/, "ws:")}/ws?orchestrationProtocol=2`,
    {
      openTimeout: "5 seconds",
    },
  ).pipe(
    Effect.provideService(Socket.WebSocketConstructor, (url) => {
      const ws = new NodeSocket.NodeWS.WebSocket(url, {
        headers: { authorization: `Bearer ${sidecar.bearer}` },
        maxPayload: 64 * 1024 * 1024,
      });
      if (recordFrame) ws.on("message", (frame) => recordFrame(frame.toString()));
      return ws;
    }),
  );
  const protocol = yield* RpcClient.makeProtocolSocket().pipe(
    Effect.provideService(Socket.Socket, socket),
    Effect.provide(RpcSerialization.layerJson),
  );
  const rpc = yield* RpcClient.make(rpcs).pipe(Effect.provideService(RpcClient.Protocol, protocol));
  const settings: T3SettingsClient = {
    getSettings: () =>
      rpc["server.getSettings"]({}).pipe(
        Effect.timeout("10 seconds"),
        Effect.mapError(() => new T3SettingsFailure({ operation: "get" })),
        Effect.catchDefect(() => new T3SettingsFailure({ operation: "get" })),
      ),
    updateSettings: (input) =>
      Schema.decodeUnknownEffect(SettingsUpdate)(input).pipe(
        Effect.flatMap((payload) => rpc["server.updateSettings"](payload)),
        Effect.timeout("10 seconds"),
        Effect.mapError(() => new T3SettingsFailure({ operation: "update" })),
        Effect.catchDefect(() => new T3SettingsFailure({ operation: "update" })),
      ),
  };
  return { ...rpc, settings };
});

export type T3Rpc = Effect.Success<ReturnType<typeof connectT3>>;
