import { stripVTControlCharacters } from "node:util";
import {
  providerInstallation,
  providerSignIn,
  type ProviderAct,
  type ProviderInstallation,
  type ProviderSignIn,
} from "@pe/agent-contracts/agent-settings";
import { Effect, Schema, Stream } from "effect";
import { Rpc } from "effect/rpc";
import type { connectT3 } from "./rpc.ts";

const optional = Schema.optionalKey;
const wireError = Schema.Struct({ message: Schema.optionalKey(Schema.String) });
const provider = Schema.Struct({
  instanceId: Schema.String,
  driver: Schema.String,
  displayName: optional(Schema.String),
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  installedVersion: optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  message: optional(Schema.String),
  auth: Schema.Struct({
    status: Schema.String,
    type: optional(Schema.String),
    label: optional(Schema.String),
    canLogout: optional(Schema.Boolean),
  }),
  setup: optional(Schema.Struct({ canInstall: Schema.Boolean, canAuthenticate: Schema.Boolean })),
  runtimePaths: optional(Schema.Struct({ homePath: Schema.String })),
  versionAdvisory: optional(
    Schema.Struct({
      canUpdate: optional(Schema.Boolean),
      latestVersion: Schema.NullOr(Schema.String),
    }),
  ),
  updateState: optional(
    Schema.Struct({ status: Schema.String, message: Schema.NullOr(Schema.String) }),
  ),
});
const providerConfig = Schema.Struct({ providers: Schema.Array(provider) });
const instance = { instanceId: Schema.String };
const flow = { ...instance, flowId: Schema.String };

export const providerRpcs = [
  Rpc.make("server.getConfig", { payload: {}, success: providerConfig, error: wireError }),
  Rpc.make("server.refreshProviders", {
    payload: { ...instance, fresh: Schema.Boolean, workspaceSnapshotsOnDemand: Schema.Boolean },
    success: providerConfig,
    error: wireError,
  }),
  Rpc.make("server.updateProvider", {
    payload: { ...instance, provider: Schema.String },
    success: providerConfig,
    error: wireError,
  }),
  Rpc.make("provider.install.subscribe", {
    payload: instance,
    success: providerInstallation,
    error: wireError,
    stream: true,
  }),
  Rpc.make("provider.install.start", {
    payload: instance,
    success: providerInstallation,
    error: wireError,
  }),
  Rpc.make("provider.install.remove", {
    payload: instance,
    success: providerInstallation,
    error: wireError,
  }),
  Rpc.make("provider.install.cancel", {
    payload: { ...instance, operationId: Schema.String },
    success: providerInstallation,
    error: wireError,
  }),
  Rpc.make("provider.auth.subscribe", {
    payload: instance,
    success: providerSignIn,
    error: wireError,
    stream: true,
  }),
  Rpc.make("provider.auth.start", {
    payload: {
      ...instance,
      methodId: optional(Schema.String),
      callbackMode: Schema.Literal("server"),
    },
    success: providerSignIn,
    error: wireError,
  }),
  Rpc.make("provider.auth.cancel", { payload: flow, success: providerSignIn, error: wireError }),
  Rpc.make("provider.auth.logout", {
    payload: instance,
    success: providerSignIn,
    error: wireError,
  }),
  Rpc.make("provider.auth.complete", {
    payload: { ...flow, callbackUrl: Schema.String },
    success: providerSignIn,
    error: wireError,
  }),
  Rpc.make("provider.auth.respond", {
    payload: { ...flow, interactionId: Schema.String, response: Schema.Json },
    success: providerSignIn,
    error: wireError,
  }),
] as const;

export type RuntimeProvider = typeof provider.Type;
export type SetupAct = Exclude<
  ProviderAct,
  { kind: "enable-provider" | "name-provider" | "set-environment" | "remove-environment" }
>;
export interface ProviderRuntime {
  readonly nativeClaude?: string;
  readonly codexHome?: string;
  list(): Effect.Effect<readonly RuntimeProvider[], unknown>;
  installation(id: string): Effect.Effect<ProviderInstallation | undefined, unknown>;
  signIn(id: string): Effect.Effect<ProviderSignIn | undefined, unknown>;
  act(act: SetupAct, driver: string): Effect.Effect<unknown, unknown>;
}

const first = <A, E>(stream: Stream.Stream<A, E>) =>
  stream.pipe(
    Stream.runHead,
    Effect.timeout("4 seconds"),
    Effect.map((value) => (value._tag === "Some" ? value.value : undefined)),
  );
type RpcClient = Pick<
  Effect.Success<ReturnType<typeof connectT3>>,
  (typeof providerRpcs)[number]["_tag"]
>;

export function providerRuntime(rpc: RpcClient): ProviderRuntime {
  return {
    list: () =>
      rpc["server.getConfig"]({}).pipe(
        Effect.map(({ providers }) => providers),
        Effect.timeout("10 seconds"),
      ),
    installation: (instanceId) => first(rpc["provider.install.subscribe"]({ instanceId })),
    signIn: (instanceId) =>
      first(rpc["provider.auth.subscribe"]({ instanceId })).pipe(
        Effect.map((state) =>
          state?.interaction?.type === "terminal"
            ? {
                ...state,
                interaction: {
                  ...state.interaction,
                  output: stripVTControlCharacters(state.interaction.output),
                },
              }
            : state,
        ),
      ),
    act: Effect.fn("ProviderRuntime.act")(function* (act, driver) {
      const { instanceId } = act;
      switch (act.kind) {
        case "install":
          return yield* rpc["provider.install.start"]({ instanceId });
        case "cancel-install":
          return yield* rpc["provider.install.cancel"]({
            instanceId,
            operationId: act.operationId,
          });
        case "remove-installation":
          return yield* rpc["provider.install.remove"]({ instanceId });
        case "update-runtime":
          return yield* rpc["server.updateProvider"]({ instanceId, provider: driver });
        case "refresh-provider":
          return yield* rpc["server.refreshProviders"]({
            instanceId,
            fresh: true,
            workspaceSnapshotsOnDemand: true,
          });
        case "sign-in":
          return yield* rpc["provider.auth.start"]({
            instanceId,
            callbackMode: "server",
            ...(act.methodId ? { methodId: act.methodId } : {}),
          });
        case "sign-out":
          return yield* rpc["provider.auth.logout"]({ instanceId });
        case "cancel-sign-in":
          return yield* rpc["provider.auth.cancel"]({ instanceId, flowId: act.flowId });
        case "finish-sign-in":
          return yield* rpc["provider.auth.complete"]({
            instanceId,
            flowId: act.flowId,
            callbackUrl: act.callbackUrl,
          });
        case "reply-sign-in":
          return yield* rpc["provider.auth.respond"]({
            instanceId,
            flowId: act.flowId,
            interactionId: act.interactionId,
            response: act.response,
          });
      }
    }, Effect.timeout("35 seconds")),
  };
}
