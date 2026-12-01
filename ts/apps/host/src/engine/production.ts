import { LaneChoice } from "@pe/agent-contracts/pea-session";
import { randomBytes } from "node:crypto";
import { delimiter, join } from "node:path";
import { Effect, FileSystem, Option, Schema, Semaphore } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { z } from "zod";
import { resolveKey } from "@pe/host-contracts/shared-keys";
import { homeKind, note, read, sha256Hex, stateKind, writeState } from "@pe/host-contracts/kinds";
import { firmHome } from "@pe/host-contracts/product-paths";
import { productPathNames } from "@pe/host-contracts/contracts";
import { T3_CONTEXT_SECRET_VARIABLE } from "@pe/runtime/context";
import { hostOwnership, hostState } from "../host-ownership.ts";
import { RunRegistry } from "../run-registry.ts";
import {
  inferenceCredential,
  registerT3ProviderHomes,
  type InferenceRoute,
} from "../t3-provider-homes.ts";
import { openEngine } from "./engine.ts";
import { builtInClaude, managedClaude } from "./provider-ids.ts";
import { attachRunBinding } from "./run-binding.ts";
import { nativeClaudeBin, withClaudeSetup } from "./claude-setup.ts";
import { codexOnPath, resolveCodexBinary, withCodexSetup } from "./codex-setup.ts";
import { AgentSettingsRefusal } from "./agent-settings.ts";
import {
  gatewayModelConfig,
  type GatewayModelReader,
  type GatewayModelRoute,
} from "./gateway-models.ts";
import { withNativeCodexAuth, type RuntimeProvider } from "./provider-wire.ts";

const providerSettings = Schema.Struct({
  providerInstances: Schema.Record(Schema.String, Schema.JsonObject),
  projectSettingsOverrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
});

function normalizeGateway(value: string) {
  const url = URL.parse(value.trim());
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    return undefined;
  return url.href.replace(/\/+$/, "");
}
const gatewayOverrideSchema = z.object({
  gateway: z
    .string()
    .refine((value) => value === "" || value === "direct" || normalizeGateway(value) !== undefined),
});
const gatewayOverrideKind = stateKind({
  schema: gatewayOverrideSchema,
  place: () => "Inference gateway override",
  segments: () => ["agent-inference.json"],
});
const firmGatewayKind = homeKind({
  schema: z.object({
    gateway: z.string().refine((value) => normalizeGateway(value) !== undefined),
  }),
  place: () => "Firm inference gateway",
  segments: () => [productPathNames.homeSettingsDirectoryName, "agent-inference.json"],
});
export const defaultLaneKind = stateKind({
  schema: z.custom<LaneChoice>(Schema.is(LaneChoice)),
  place: () => "Default inference lane",
  segments: () => ["agent-default-lane.json"],
});

class InferencePolicyFailure extends Schema.TaggedError<InferencePolicyFailure>()(
  "InferencePolicyFailure",
  { operation: Schema.Literals(["read", "write"]), cause: Schema.Unknown },
) {}

const inferencePolicy = (machine: ReturnType<typeof hostState>) => ({
  gateway: () =>
    Effect.try({
      try: () => {
        const override = read(gatewayOverrideKind.in(machine));
        const root = firmHome().root;
        const firm = root ? read(firmGatewayKind.in({ root, tier: "firm", machine })) : undefined;
        if (
          (override.kind !== "ok" && override.kind !== "missing") ||
          (firm && firm.kind !== "ok" && firm.kind !== "missing")
        )
          throw Error("The inference gateway settings could not be read.");
        return {
          override:
            override.kind === "ok"
              ? (normalizeGateway(override.value.gateway) ?? override.value.gateway)
              : "",
          firm: firm?.kind === "ok" ? normalizeGateway(firm.value.gateway)! : "",
        };
      },
      catch: (cause) => new InferencePolicyFailure({ operation: "read", cause }),
    }),
  setGateway: Effect.fn("InferencePolicy.setGateway")(function* (input: string) {
    const value = input.trim();
    const gateway = value === "direct" || value === "" ? value : normalizeGateway(value);
    if (gateway === undefined) return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    yield* Effect.try({
      try: () => writeState(gatewayOverrideKind.in(machine), JSON.stringify({ gateway })),
      catch: (cause) => new InferencePolicyFailure({ operation: "write", cause }),
    });
  }),
});

const personalEnvironment = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      value: Schema.optionalKey(Schema.String),
      valueRedacted: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

const hasPersonalKey = (instance: Schema.JsonObject | undefined, name: string) => {
  const entries = personalEnvironment(instance?.environment);
  return (
    entries._tag === "Some" &&
    entries.value.some(
      (entry) => entry.name.toUpperCase() === name && (entry.valueRedacted || entry.value?.trim()),
    )
  );
};

const hasSubscription = (provider: RuntimeProvider | undefined) =>
  provider?.auth.status === "authenticated" && provider.auth.type === "chatgpt";

export type InferencePlan = {
  codex: InferenceRoute;
  claude: InferenceRoute;
  codexMode: "managed" | "existing";
};
const samePlan = (a: InferencePlan, b: InferencePlan) =>
  a.codex.gateway === b.codex.gateway &&
  a.codex.credential === b.codex.credential &&
  a.claude.gateway === b.claude.gateway &&
  a.claude.credential === b.claude.credential &&
  a.codexMode === b.codexMode;

export const openHostEngine = Effect.fn("T3Engine.openHost")(function* (
  hostBaseUrl: string,
  readGatewayModels: GatewayModelReader,
  previous?: InferencePlan,
) {
  const machine = hostState();
  const runs = yield* RunRegistry;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const providerWrites = yield* Semaphore.make(1);
  const policy = inferencePolicy(machine);
  const baseDir = join(machine.state, "t3");
  const sidecarData = join(baseDir, "userdata");
  // T3 v0.1.13 hashes the driver and binding ID for its credential slot. Presence chooses
  // the startup probe mode. Only the managed provider can confirm the saved login.
  const managedDriver = "codex-chatgpt";
  const managedSlot = `provider-auth-${sha256Hex(`${managedDriver.length}:${managedDriver}codex`)}.bin`;
  const managedCredential = fs.exists(join(sidecarData, "secrets", managedSlot));
  const openai = resolveKey(undefined, "openai.api-key", machine);
  const anthropic = resolveKey(undefined, "anthropic.api-key", machine);
  const exchangeSecret = randomBytes(32).toString("base64url");
  // These are Pe-authored provider configuration homes. The sidecar database and runtime are foreign.
  const codexHome = join(machine.state, "t3-provider-homes", "codex");
  const claudeHome = join(machine.state, "t3-provider-homes", "claude");
  const gatewayUrl = Effect.map(policy.gateway(), ({ override, firm }) =>
    override === "direct" ? "" : override || firm,
  );
  const codexNativeSubscription = fs.readFileString(join(codexHome, "auth.json")).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            auth_mode: Schema.optionalKey(Schema.String),
            tokens: Schema.optionalKey(Schema.Struct({ access_token: Schema.NonEmptyString })),
          }),
        ),
      ),
    ),
    Effect.map(
      ({ auth_mode, tokens }) => !!tokens && (auth_mode === undefined || auth_mode === "chatgpt"),
    ),
    Effect.orElseSucceed(() => false),
  );
  const claudeSubscription = Effect.gen(function* () {
    const native = join(nativeClaudeBin(), process.platform === "win32" ? "claude.exe" : "claude");
    const binary = (yield* fs.exists(native)) ? native : "claude";
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(ANTHROPIC_|CLAUDE_|OPENAI_|CODEX_)/i.test(key),
      ),
    );
    const output = yield* spawner.string(
      ChildProcess.make(binary, ["auth", "status", "--json"], {
        env: { ...env, CLAUDE_CONFIG_DIR: claudeHome },
        stdin: "ignore",
        stderr: "ignore",
      }),
    );
    const status = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        Schema.Struct({
          loggedIn: Schema.Boolean,
          authMethod: Schema.String,
        }),
      ),
    )(output);
    return status.loggedIn && status.authMethod === "claude.ai";
  }).pipe(
    Effect.scoped,
    Effect.timeout("4 seconds"),
    Effect.orElseSucceed(() => false),
  );
  const plan = Effect.fn("InferencePolicy.plan")(function* (
    instances: typeof providerSettings.Type.providerInstances,
    providers: readonly RuntimeProvider[],
    probeSavedManagedLogin: boolean,
  ) {
    const [gateway, nativeCodex, nativeClaude, managedSaved] = yield* Effect.all(
      [gatewayUrl, codexNativeSubscription, claudeSubscription, managedCredential],
      { concurrency: 4 },
    );
    const actual = providers.find((row) => row.instanceId === "codex");
    const config = Schema.decodeUnknownOption(Schema.Struct({ setupMode: Schema.String }))(
      instances.codex?.config,
    );
    const managed =
      !gateway &&
      ((probeSavedManagedLogin && managedSaved) ||
        (config._tag === "Some" &&
          config.value.setupMode === "managed" &&
          (hasSubscription(actual) || (managedSaved && actual?.auth.status === "unknown"))));
    const codex = inferenceCredential({
      gateway,
      subscription: nativeCodex || managed,
      personalKey: hasPersonalKey(instances.codex, "OPENAI_API_KEY"),
      firmKey: "value" in openai,
    });
    const claude = inferenceCredential({
      gateway,
      subscription: nativeClaude,
      personalKey: hasPersonalKey(instances[managedClaude], "ANTHROPIC_API_KEY"),
      firmKey: "value" in anthropic,
    });
    return {
      codex: { gateway, credential: codex },
      claude: { gateway, credential: claude },
      codexMode:
        !gateway && (managed || (!nativeCodex && codex === "none")) ? "managed" : "existing",
    } satisfies InferencePlan;
  });
  const persisted = previous
    ? undefined
    : yield* fs
        .readFileString(join(sidecarData, "settings.json"))
        .pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(providerSettings))),
          Effect.option,
        );
  const applied =
    previous ??
    (yield* plan(persisted?._tag === "Some" ? persisted.value.providerInstances : {}, [], true));
  const peReleases = join(machine.state, "provider-tools", "codex", "releases");
  const resolveBinary = resolveCodexBinary(
    join(baseDir, "tools", "codex"),
    peReleases,
    codexOnPath().pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
  ).pipe(Effect.provideService(FileSystem.FileSystem, fs));
  const initialCodex = applied.codexMode === "existing" ? yield* resolveBinary : undefined;
  const providerHomes = yield* registerT3ProviderHomes({
    codexHome,
    claudeHome,
    codex: applied.codex,
    claude: applied.claude,
    sourceRoot: hostOwnership.sourceRoot,
    hostBaseUrl,
  });
  const gatewayCatalog = applied.codex.gateway
    ? {
        read: readGatewayModels(applied.codex.gateway),
        routes: new Map<string, GatewayModelRoute>([
          ["codex", { endpoint: "/v1/responses", credential: applied.codex.credential }],
          [managedClaude, { endpoint: "/v1/messages", credential: applied.claude.credential }],
        ]),
      }
    : undefined;
  const defaultLane = defaultLaneKind.in(machine);
  const savedDefault = yield* Effect.sync(() => read(defaultLane));
  const defaultChoice = savedDefault.kind === "ok" ? savedDefault.value : undefined;
  const engine = yield* openEngine({
    baseDir,
    routes: applied,
    ...(defaultChoice ? { defaultChoice } : {}),
    saveDefault: (choice) =>
      Effect.try({
        try: () => {
          writeState(defaultLane, JSON.stringify(choice));
        },
        catch: (cause) => new InferencePolicyFailure({ operation: "write", cause }),
      }),
    workspaceRoot: machine.agent,
    ...(gatewayCatalog ? { gatewayCatalog } : {}),
    env: {
      CODEX_HOME: codexHome,
      CLAUDE_CONFIG_DIR: claudeHome,
      PATH: [process.env.PATH, nativeClaudeBin()].filter(Boolean).join(delimiter),
      [T3_CONTEXT_SECRET_VARIABLE]: exchangeSecret,
      ...(!applied.codex.gateway && applied.codex.credential === "firm-key" && "value" in openai
        ? { OPENAI_API_KEY: openai.value }
        : {}),
      ...(!applied.claude.gateway &&
      applied.claude.credential === "firm-key" &&
      "value" in anthropic
        ? { ANTHROPIC_API_KEY: anthropic.value }
        : {}),
    },
    bindRuns: (feed) =>
      attachRunBinding(feed, exchangeSecret, (thread) =>
        Effect.sync(() => {
          const reason = "Claude did not connect to Pea within 15 seconds.";
          note(machine, {
            class: "keep",
            place: "Pea Claude",
            path: thread,
            sha256: sha256Hex(`${thread}:${reason}`),
            reason,
          });
        }),
      ).pipe(
        Effect.provideService(RunRegistry, runs),
        Effect.map(({ closePeRunAuthority }) => ({
          closePeRunAuthority: (ref) => Effect.sync(() => closePeRunAuthority(ref)),
        })),
      ),
  });
  const readSettings = () =>
    engine.settings
      .getSettings()
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(providerSettings)));
  const decodeObject = Schema.decodeUnknownOption(Schema.JsonObject);
  const asObject = (value: unknown) => Option.getOrUndefined(decodeObject(value)) ?? {};
  const configOf = (instance: Schema.JsonObject | undefined) => asObject(instance?.config);
  const { providerInstances, projectSettingsOverrides } = yield* readSettings();
  const readAppliedModels = gatewayCatalog?.read ?? Effect.succeed(undefined);
  // T3 chooses enabled instances for native delegation independently of Pea's lane reading.
  for (const [id, instance] of Object.entries<Schema.JsonObject>({
    [builtInClaude]: { driver: builtInClaude },
    ...providerInstances,
  })) {
    if (
      id === "codex" ||
      id === managedClaude ||
      instance.enabled === false ||
      typeof instance.driver !== "string"
    )
      continue;
    yield* engine.settings.updateSettings({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: id,
        instance: { ...instance, driver: instance.driver, enabled: false },
      },
    });
  }
  // A project override wins over the global switch in T3's delegation target check.
  const disabledOverrides = Object.fromEntries(
    Object.entries(projectSettingsOverrides ?? {}).flatMap(([projectId, project]) => {
      const overrides = asObject(project.providerInstances);
      const disabled = Object.entries(overrides).flatMap(([id, value]) => {
        if (id === "codex" || id === managedClaude) return [];
        const override = asObject(value);
        return override.enabled === true ? [[id, { ...override, enabled: false }]] : [];
      });
      return disabled.length
        ? [
            [
              projectId,
              { ...project, providerInstances: { ...overrides, ...Object.fromEntries(disabled) } },
            ],
          ]
        : [];
    }),
  );
  if (Object.keys(disabledOverrides).length)
    yield* engine.settings.updateSettings({
      patch: { projectSettingsOverrides: disabledOverrides },
    });
  const configureCodex = Effect.fn("InferencePolicy.configureCodex")(function* (
    codex: Schema.JsonObject | undefined,
    binaryPath: string | undefined,
  ) {
    const existingConfig = configOf(codex);
    const configured = gatewayModelConfig(
      existingConfig,
      gatewayCatalog?.routes.get("codex"),
      yield* readAppliedModels,
    );
    if (
      codex?.driver === "codex" &&
      existingConfig.setupMode === applied.codexMode &&
      existingConfig.homePath === codexHome &&
      configured === existingConfig &&
      (binaryPath === undefined || existingConfig.binaryPath === binaryPath)
    )
      return;
    yield* engine.settings.updateSettings({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: "codex",
        instance: {
          ...codex,
          driver: "codex",
          config: {
            ...configured,
            setupMode: applied.codexMode,
            homePath: codexHome,
            ...(binaryPath ? { binaryPath } : {}),
          },
        },
      },
    });
  });
  yield* configureCodex(
    providerInstances.codex,
    applied.codexMode === "existing" ? (initialCodex?.path ?? "codex") : undefined,
  );
  const claude = providerInstances[managedClaude];
  const existingClaude = configOf(claude);
  const configuredClaude = gatewayModelConfig(
    existingClaude,
    gatewayCatalog?.routes.get(managedClaude),
    yield* readAppliedModels,
  );
  // The native MCP configuration and posture are Pe-owned. Keep them on a dedicated instance and
  // rewrite its launch args when a newer host changes them; other fields stay the person's.
  if (
    claude?.driver !== builtInClaude ||
    claude?.displayName !== "Claude" ||
    existingClaude.homePath !== claudeHome ||
    configuredClaude !== existingClaude ||
    existingClaude.launchArgs !== providerHomes.claudeLaunchArgs
  ) {
    yield* engine.settings.updateSettings({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: managedClaude,
        instance: {
          ...claude,
          displayName: "Claude",
          driver: "claudeAgent",
          config: {
            ...configuredClaude,
            homePath: claudeHome,
            launchArgs: providerHomes.claudeLaunchArgs,
          },
        },
      },
    });
  }
  const claudeProviders = yield* withClaudeSetup(engine.providers, managedClaude, claudeHome);
  let providers = claudeProviders;
  if (applied.codexMode === "existing") {
    const setup = yield* withCodexSetup(
      claudeProviders,
      peReleases,
      initialCodex,
      resolveBinary,
      providerWrites,
      (path) =>
        readSettings().pipe(
          Effect.flatMap(({ providerInstances }) => configureCodex(providerInstances.codex, path)),
        ),
    );
    providers = setup.providers(yield* withNativeCodexAuth(claudeProviders, codexHome, setup.path));
  }
  let next: InferencePlan | undefined;
  const reconcile = Effect.fn("InferencePolicy.reconcile")(function* () {
    const [{ providerInstances }, statuses] = yield* Effect.all(
      [readSettings(), providers.list()],
      { concurrency: 2 },
    );
    const desired = yield* plan(providerInstances, statuses, Boolean(applied.codex.gateway));
    next = samePlan(applied, desired) ? undefined : desired;
    if (next) return { kind: "route" as const, plan: next };
    if (!gatewayCatalog) return;

    const reading = yield* gatewayCatalog.read;
    const modelChanges = [...gatewayCatalog.routes].filter(([id, route]) => {
      const config = configOf(providerInstances[id]);
      return gatewayModelConfig(config, route, reading) !== config;
    });
    if (!modelChanges.length) return;
    return {
      kind: "models" as const,
      apply: providerWrites.withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          const { providerInstances } = yield* readSettings();
          for (const [id, route] of modelChanges) {
            const instance = providerInstances[id];
            if (typeof instance?.driver !== "string") continue;
            const config = configOf(instance);
            const configured = gatewayModelConfig(config, route, reading);
            if (configured === config) continue;
            yield* engine.settings.updateSettings({
              patch: {},
              providerInstanceMutation: {
                operation: "upsert",
                instanceId: id,
                instance: { ...instance, driver: instance.driver, config: configured },
              },
            });
          }
        }),
      ),
    };
  });
  return {
    ...engine,
    reconcile,
    providers: {
      ...providers,
      lanes: engine.providers.lanes,
      forgetSend: engine.providers.forgetSend,
      providerWrites,
      inference: {
        ...policy,
        applied: (id: string) =>
          id === "codex" ? applied.codex : id === managedClaude ? applied.claude : undefined,
        pending: () => next !== undefined,
      },
    },
  };
});
