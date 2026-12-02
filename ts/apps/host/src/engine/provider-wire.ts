import type { Secret } from "@pe/host-contracts/credential-read";
import type { LaneId } from "@pe/agent-contracts/pea-session";
import { engineDiagnostics } from "./diagnostic.ts";
import type { AppliedLanes, LaneRoute, SubscriptionAccount } from "./lanes.ts";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import {
  providerInstallation,
  providerSignIn,
  type AgentSettingsAct,
  type ProviderAct,
  type ProviderInstallation,
  type ProviderSignIn,
} from "@pe/agent-contracts/agent-settings";
import { Cause, Effect, Fiber, Schema, Stream, type Semaphore } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { Rpc } from "effect/rpc";
import type { connectT3 } from "./rpc.ts";
import { programCommand } from "./engine-path.ts";
import type { EngineInstallation } from "./lanes.ts";
import type { Lane } from "@pe/agent-contracts/pea-session";
import type { GatewayReading } from "./gateway-models.ts";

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

type RuntimeProvider = typeof provider.Type;
type PublicSetupAct = Exclude<
  ProviderAct,
  { kind: "enable-provider" | "name-provider" | "set-environment" | "remove-environment" }
>;
type SetupAct = PublicSetupAct extends infer Act
  ? Act extends PublicSetupAct
    ? Omit<Act, "instanceId"> & { instanceId: string }
    : never
  : never;
export interface ProviderRuntime {
  readonly browserForcedOnByMachine?: boolean;
  readonly lanes?: () => AppliedLanes;
  readonly diagnostics?: typeof engineDiagnostics;
  readonly forgetSend?: (lane: LaneId) => void;
  readonly providerWrites?: (act: AgentSettingsAct, entry: LaneRoute) => Semaphore.Semaphore;
  readonly nativeClaude?: string;
  readonly nativeCodex?: string;
  readonly engineInstallation: (name: Lane["engine"]) => EngineInstallation;
  readonly checkAppliedPrograms?: () => Effect.Effect<void>;
  readonly subscriptionAccount?: (entry: LaneRoute) => SubscriptionAccount;
  readonly codexSetup?: () => {
    installation: ProviderInstallation | undefined;
  };
  readonly inference?: {
    readonly retryUnavailable?: () => Effect.Effect<void, unknown>;
    readonly gateway: () => Effect.Effect<{ override: string; firm: string }, unknown>;
    readonly gatewayReading: (address: string) => Effect.Effect<GatewayReading | undefined>;
    readonly setGateway: (value: string) => Effect.Effect<void, unknown>;
    readonly setKey: (lane: LaneRoute, key?: Secret) => Effect.Effect<void, unknown>;
    readonly keyFingerprint?: (
      lane: LaneRoute,
      environment: unknown,
    ) => Effect.Effect<string | undefined>;
    readonly binaryPath?: (name: Lane["engine"]) => Effect.Effect<string | null | undefined>;
    readonly setBinaryPath?: (name: Lane["engine"], path: string) => Effect.Effect<void, unknown>;
  };
  list(): Effect.Effect<readonly RuntimeProvider[], unknown>;
  installation(id: string): Effect.Effect<ProviderInstallation | undefined, unknown>;
  signIn(id: string): Effect.Effect<ProviderSignIn | undefined, unknown>;
  act(act: SetupAct, driver: string): Effect.Effect<unknown, unknown>;
}

class NativeCodexAuthFailed extends Schema.TaggedError<NativeCodexAuthFailed>()(
  "NativeCodexAuthFailed",
  {},
) {}

export const withNativeCodexAuth = Effect.fn("ProviderRuntime.withNativeCodexAuth")(function* (
  runtime: ProviderRuntime,
  instanceId: string,
  home: string,
  path: string,
  configuredBinary: () => Effect.Effect<string | undefined, unknown>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const diagnostics = runtime.diagnostics ?? engineDiagnostics;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(OPENAI_|CODEX_|ANTHROPIC_|CLAUDE_)/i.test(key),
    ),
  );
  env.CODEX_HOME = home;
  let state: ProviderSignIn | undefined;
  let login: Fiber.Fiber<void> | undefined;
  const command = (args: readonly string[]) =>
    configuredBinary().pipe(
      Effect.flatMap((binary) => programCommand("codex", binary, args, { ...env, PATH: path })),
    );
  const refresh = () =>
    runtime.act({ kind: "refresh-provider", instanceId }, "codex").pipe(Effect.ignore);
  return {
    ...runtime,
    nativeCodex: instanceId,
    signIn: (id) => (id === instanceId ? Effect.sync(() => state) : runtime.signIn(id)),
    act: Effect.fn("NativeCodexAuth.act")(function* (act, driver) {
      if (act.instanceId !== instanceId) return yield* runtime.act(act, driver);
      if (act.kind === "sign-in") {
        if (login) return yield* new NativeCodexAuthFailed();
        const launch = yield* command(["login", "--device-auth"]);
        const flowId = randomUUID();
        state = { phase: "starting", flowId, message: "Starting ChatGPT sign-in." };
        let tail = "";
        let exitCode: number | undefined;
        login = yield* Effect.gen(function* () {
          const child = yield* spawner.spawn(launch);
          yield* Effect.all(
            [
              child.all.pipe(
                Stream.decodeText(),
                Stream.runForEach((chunk) =>
                  Effect.sync(() => {
                    tail = (tail + stripVTControlCharacters(chunk)).slice(-8192);
                    const url = tail.match(/https:\/\/auth\.openai\.com\/codex\/device\b/)?.[0];
                    const userCode = tail.match(/\b[A-Z0-9]{4,6}-[A-Z0-9]{4,6}\b/)?.[0];
                    if (url && userCode)
                      state = {
                        phase: "waiting",
                        flowId,
                        message: "Enter the device code to finish signing in with ChatGPT.",
                        interaction: { id: flowId, type: "deviceCode", url, userCode },
                      };
                  }),
                ),
              ),
              child.exitCode.pipe(
                Effect.flatMap((code) => {
                  exitCode = code;
                  return code === 0 ? Effect.void : new NativeCodexAuthFailed();
                }),
              ),
            ],
            { concurrency: 2 },
          );
        }).pipe(
          Effect.scoped,
          Effect.timeout("10 minutes"),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              login = undefined;
              state =
                exit._tag === "Success"
                  ? { phase: "succeeded", flowId, message: "Signed in with ChatGPT." }
                  : {
                      phase: "failed",
                      flowId,
                      message:
                        "ChatGPT sign-in did not finish. Enable device code authorization in your ChatGPT security settings and try again.",
                    };
            }),
          ),
          Effect.onExit((exit) =>
            diagnostics.event("setup-operation", {
              act: "sign-in",
              setupId: instanceId,
              operationId: flowId,
              outcome:
                exit._tag === "Success"
                  ? "succeeded"
                  : Cause.hasInterruptsOnly(exit.cause)
                    ? "cancelled"
                    : "failed",
              exitCode,
            }),
          ),
          Effect.ignore,
          Effect.tap(refresh),
          Effect.forkIn(scope),
        );
        return;
      }
      if (act.kind === "cancel-sign-in") {
        if (!login || act.flowId !== state?.flowId) return yield* new NativeCodexAuthFailed();
        yield* Fiber.interrupt(login);
        state = { phase: "cancelled", flowId: act.flowId, message: "Sign-in cancelled." };
        return;
      }
      if (act.kind === "sign-out") {
        if (
          login ||
          (yield* command(["logout"]).pipe(
            Effect.flatMap(spawner.exitCode),
            Effect.timeout("15 seconds"),
          )) !== 0
        )
          return yield* new NativeCodexAuthFailed();
        state = undefined;
        return yield* refresh();
      }
      return yield* runtime.act(act, driver);
    }),
  } satisfies ProviderRuntime;
});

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

export function providerRuntime(
  rpc: RpcClient,
  refresh: (instanceId: string) => Effect.Effect<unknown, unknown>,
): Pick<ProviderRuntime, "act" | "list" | "installation" | "signIn"> {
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
          return yield* refresh(instanceId);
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
