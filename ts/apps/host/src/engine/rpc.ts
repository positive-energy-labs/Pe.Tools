import { reveal, type Secret } from "@pe/host-contracts/credential-read";
import { NodeSocket } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import type { T3SettingsClient } from "./agent-settings.ts";
import { makeEngineDiagnostics, type FrameSink } from "./diagnostic.ts";
import { providerRpcs } from "./provider-wire.ts";
import {
  Attachment,
  ConfigFrame,
  LaunchReceipt,
  Project,
  Projection,
  ShellFrame,
  ShellThread,
  ThreadFrame,
  WorkspaceProviderCatalog,
} from "./wire.ts";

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
const rpcs = RpcGroup.make(
  ...providerRpcs,
  Rpc.make("orchestration.subscribeShell", {
    payload: { afterSequence: sequence },
    success: ShellFrame,
    error: wireError,
    stream: true,
  }),
  Rpc.make("orchestration.getArchivedShellSnapshot", {
    payload: {},
    success: Schema.Struct({ snapshotSequence: Schema.Int, threads: Schema.Array(ShellThread) }),
    error: wireError,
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
  Rpc.make("attachments.createUploadUrl", {
    payload: {
      type: Schema.Literals(["image", "file"]),
      name: Attachment.fields.name,
      mimeType: Attachment.fields.mimeType,
      sizeBytes: Attachment.fields.sizeBytes,
    },
    success: Schema.Struct({
      attachmentId: Attachment.fields.id,
      relativeUrl: Schema.String.check(
        Schema.isPattern(/^\/api\/attachments\/upload\/[\w-]+\.[\w-]+$/),
      ),
    }),
    error: wireError,
  }),
  Rpc.make("attachments.delete", {
    payload: { attachmentId: Attachment.fields.id },
    success: Schema.Unknown,
    error: wireError,
  }),
  Rpc.make("server.getSettings", {
    payload: {},
    success: Schema.Unknown,
    error: wireError,
  }),
  Rpc.make("subscribeServerConfig", {
    payload: { workspaceSnapshotsOnDemand: Schema.Boolean },
    success: ConfigFrame,
    error: wireError,
    stream: true,
  }),
  Rpc.make("server.refreshProviders", {
    // One declaration serves the composer's command catalog (cwd) and the Providers page (fresh).
    payload: {
      instanceId: Schema.NonEmptyString,
      cwd: Schema.optionalKey(Schema.NonEmptyString),
      fresh: Schema.optionalKey(Schema.Boolean),
      workspaceSnapshotsOnDemand: Schema.Boolean,
    },
    success: WorkspaceProviderCatalog,
    error: wireError,
  }),
  Rpc.make("server.updateSettings", {
    payload: SettingsUpdate,
    success: Schema.Unknown,
    error: wireError,
  }),
);

export const connectT3 = Effect.fn("T3Rpc.connect")(function* (
  sidecar: { origin: string; bearer: Secret },
  recordFrame?: FrameSink,
  diagnostics = makeEngineDiagnostics(() => []),
) {
  const socket = yield* Socket.makeWebSocket(
    `${sidecar.origin.replace(/^http:/, "ws:")}/ws?orchestrationProtocol=2`,
    {
      openTimeout: "5 seconds",
    },
  ).pipe(
    Effect.provideService(Socket.WebSocketConstructor, (url) => {
      const ws = new NodeSocket.NodeWS.WebSocket(url, {
        headers: { authorization: `Bearer ${reveal(sidecar.bearer)}` },
        maxPayload: 64 * 1024 * 1024,
      });
      // Effect removes its listeners before closing the socket. Closing a
      // connecting Node socket can then emit an error on the next tick.
      ws.on("error", () => undefined);
      if (recordFrame)
        ws.on("message", (frame) => {
          const bytes = Array.isArray(frame)
            ? Buffer.concat(frame)
            : Buffer.isBuffer(frame)
              ? frame
              : Buffer.from(frame);
          diagnostics.recordFrame(recordFrame, bytes.toString("utf8"));
        });
      return ws;
    }),
  );
  // Match the pinned T3 client's allowance for a busy sidecar between five-second pings.
  const protocol = yield* RpcClient.makeProtocolSocket({ pingTimeout: "15 seconds" }).pipe(
    Effect.provideService(Socket.Socket, socket),
    Effect.provide(RpcSerialization.layerJson),
  );
  const rpc = yield* RpcClient.make(rpcs).pipe(Effect.provideService(RpcClient.Protocol, protocol));
  const settings: T3SettingsClient<T3SettingsFailure> = {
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
  const subscribeShell = rpc["orchestration.subscribeShell"];
  const subscribeThread = rpc["orchestration.subscribeThread"];
  const getArchivedShellSnapshot = rpc["orchestration.getArchivedShellSnapshot"];
  const subscribeConfig = rpc.subscribeServerConfig;
  const dispatchCommand = rpc["orchestration.dispatchCommand"];
  return {
    ...rpc,
    "orchestration.subscribeShell": (input: Parameters<typeof subscribeShell>[0]) =>
      subscribeShell(input),
    "orchestration.subscribeThread": (input: Parameters<typeof subscribeThread>[0]) =>
      subscribeThread(input),
    "orchestration.getArchivedShellSnapshot": () => getArchivedShellSnapshot({}),
    subscribeServerConfig: (input: Parameters<typeof subscribeConfig>[0]) => subscribeConfig(input),
    "orchestration.dispatchCommand": (input: Parameters<typeof dispatchCommand>[0]) =>
      dispatchCommand(input),
    settings,
  };
});
