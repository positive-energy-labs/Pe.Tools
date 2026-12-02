import {
  readCredential,
  releaseCredential,
  reveal,
  type Secret,
} from "@pe/host-contracts/credential-read";
import { LaneChoice, LaneIdentity, type Lane, type LaneId } from "@pe/agent-contracts/pea-session";
import { randomBytes } from "node:crypto";
import { delimiter, dirname, join, resolve } from "node:path";
import { Clock, Effect, FileSystem, Option, Schema, Semaphore, Stream } from "effect";
import { z } from "zod";
import { minimumInferenceKeyLength, resolveKey } from "@pe/host-contracts/shared-keys";
import { read, stateKind, updateState } from "@pe/host-contracts/kinds";
import { firmHome } from "@pe/host-contracts/product-paths";
import { gatewayOverrideKind, normalizeGateway, readGatewaySettings } from "./gateway-settings.ts";
import { T3_CONTEXT_SECRET_VARIABLE } from "@pe/runtime/context";
import { hostOwnership, hostState } from "../host-ownership.ts";
import { RunRegistry } from "../run-registry.ts";
import { ChatBrowser } from "../chat-browser.ts";
import { checkEngineBrowserPolicy } from "./browser-policy.ts";
import { codexLaneArgs, laneKeyName, registerT3ProviderHomes } from "../t3-provider-homes.ts";
import { openEngine } from "./engine.ts";
import {
  blockedGatewayLane,
  isKeyedSetup,
  laneRoute,
  randomPersonalRevision,
  type LaneRoute,
  PersonalRevision,
} from "./lanes.ts";
import { attachRunBinding } from "./run-binding.ts";
import { nativeClaudeBin, withClaudeSetup } from "./claude-setup.ts";
import { resolveCodexBinary, withCodexSetup } from "./codex-setup.ts";
import { AgentSettingsRefusal } from "./agent-settings.ts";
import {
  gatewayModelConfig,
  type GatewayModelReader,
  type GatewayReading,
} from "./gateway-models.ts";
import { withNativeCodexAuth } from "./provider-wire.ts";
import { safeKeyFingerprint, unknownEvidence, type SavedSetupEvidence } from "./diagnostic.ts";
import { gatewayHostForAudit, projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import {
  isCredentialName,
  registerDiagnosticSecrets,
} from "@pe/agent-contracts/diagnostic-redaction";
import { openKeyFingerprint } from "./inference-secrets.ts";
import { publishDiagnosticHomes } from "./diagnostics-homes.ts";
import { sidecarEngineHomes } from "./sidecar.ts";

const providerSettings = Schema.Struct({
  providerInstances: Schema.Record(Schema.String, Schema.JsonObject),
  projectSettingsOverrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
});

export const defaultLaneKind = stateKind({
  schema: z.custom<LaneChoice>(Schema.is(LaneChoice)),
  place: () => "Default for new chats",
  segments: () => ["agent-default-lane.json"],
});

class InferencePolicyFailure extends Schema.TaggedError<InferencePolicyFailure>()(
  "InferencePolicyFailure",
  { operation: Schema.Literals(["read", "write"]) },
) {}

const inferencePolicy = (machine: ReturnType<typeof hostState>) => ({
  gateway: () =>
    Effect.try({
      try: () => readGatewaySettings(machine),
      catch: () => new InferencePolicyFailure({ operation: "read" }),
    }),
  setGateway: Effect.fn("InferencePolicy.setGateway")(function* (input: string) {
    const value = input.trim();
    const gateway = value === "direct" || value === "" ? value : normalizeGateway(value);
    if (gateway === undefined) return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    yield* Effect.try({
      try: () => updateState(gatewayOverrideKind.in(machine), () => ({ gateway })),
      catch: () => new InferencePolicyFailure({ operation: "write" }),
    });
  }),
});

const personalLanesKind = stateKind({
  schema: z.object({
    codex: z
      .string()
      .uuid()
      .transform((value) => PersonalRevision.make(value))
      .optional(),
    claude: z
      .string()
      .uuid()
      .transform((value) => PersonalRevision.make(value))
      .optional(),
  }),
  place: () => "Personal inference key references",
  segments: () => ["agent-personal-lanes.json"],
  onInvalid: "keep",
});

const decodeObject = Schema.decodeUnknownOption(Schema.JsonObject);
const asObject = (value: unknown) => Option.getOrUndefined(decodeObject(value)) ?? {};
const engines = ["codex", "claude"] as const;
const driverFor = { codex: "codex", claude: "claudeAgent" } as const;
const managedInstance = (id: string) => isKeyedSetup(id) || /^pea-[a-f0-9]{60}$/.test(id);
const maxIdentityBytes = 4 * 1024 * 1024;
const usesSeed = ({ pays, via }: LaneIdentity) => pays === "firm-key" || via.kind === "gateway";
// History labels were presentation strings. Keep a compatible identity while projecting its
// address at the same boundary as a live lane. Files with an incompatible identity are skipped.
const decodeIdentity = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...LaneIdentity.fields,
      via: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("direct") }),
        Schema.Struct({ kind: Schema.Literal("gateway"), name: Schema.NonEmptyString }),
      ]),
    }),
  ),
);
const identityKind = stateKind<LaneIdentity, [string]>({
  schema: z.custom<LaneIdentity>(Schema.is(LaneIdentity)),
  place: () => "Chat engine history",
  segments: (id: string) => ["t3", "provider-identities", id],
});
const instanceEnvironment = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      value: Schema.optionalKey(Schema.String),
      valueRedacted: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);
const fingerprintReceipt = Schema.Struct({
  setupId: Schema.String,
  seedId: Schema.String,
  digest: Schema.String,
});
const decodeFingerprintReceipt = Schema.decodeUnknownOption(
  Schema.fromJsonString(fingerprintReceipt),
);
const fingerprintKind = stateKind<typeof fingerprintReceipt.Type, [string]>({
  schema: z.custom<typeof fingerprintReceipt.Type>(Schema.is(fingerprintReceipt)),
  place: () => "Inference key fingerprint",
  segments: (engine: string) => ["secrets", `inference-${engine}-personal-key.json`],
});

export const openHostEngine = Effect.fn("T3Engine.openHost")(function* (
  hostBaseUrl: string,
  readGatewayModels: GatewayModelReader,
) {
  const machine = hostState();
  const runs = yield* RunRegistry;
  const browser = Option.getOrUndefined(yield* Effect.serviceOption(ChatBrowser));
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const providerWrites = yield* Semaphore.make(1);
  const policy = inferencePolicy(machine);
  const baseDir = join(machine.state, "t3");
  const sqliteRoot = resolve(baseDir, "lane-state");
  const identityRoot = join(baseDir, "provider-identities");
  const exchangeSlot = `t3:exchange:${baseDir}`;
  const exchangeSecret = readCredential(exchangeSlot, () => randomBytes(32).toString("base64url"));
  // Retired setup IDs can be credential verifiers and still appear in chat history.
  const diagnosticSecrets = new Set<string>();
  const unregisterSecrets = registerDiagnosticSecrets(() => diagnosticSecrets);
  const providerSlots = new Set<string>();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unregisterSecrets();
      releaseCredential(exchangeSlot, exchangeSecret);
      for (const slot of providerSlots) releaseCredential(slot);
    }),
  );
  yield* fs.makeDirectory(identityRoot, { recursive: true });
  const history = yield* Effect.forEach(
    (yield* fs.readDirectory(identityRoot)).filter(managedInstance),
    (id) =>
      Effect.gen(function* () {
        const path = join(identityRoot, id);
        const info = yield* fs.stat(path);
        if (info.type !== "File" || info.size > BigInt(maxIdentityBytes)) return;
        // Bound the read even if the file grows after stat.
        const bytes = Buffer.concat(
          yield* Stream.runCollect(fs.stream(path, { bytesToRead: maxIdentityBytes + 1 })),
        );
        if (bytes.length > maxIdentityBytes) return;
        const identity = yield* decodeIdentity(bytes.toString("utf8"));
        if (identity.id !== id) return;
        return identity.via.kind === "gateway"
          ? {
              ...identity,
              via: { kind: "gateway" as const, name: projectGatewayOrigin(identity.via.name) },
            }
          : { ...identity, via: identity.via };
      }).pipe(Effect.orElseSucceed(() => undefined)),
  );
  const descriptions = history.filter((identity) => identity !== undefined);
  const savedIdentities = new Map<LaneId, LaneIdentity>(
    descriptions.map((identity) => [identity.id, identity]),
  );
  // Old firm and gateway ids are credential verifiers. Keep them for chat lookup only.
  for (const identity of descriptions)
    if (usesSeed(identity) && !isKeyedSetup(identity.id)) diagnosticSecrets.add(identity.id);
  const codexHome = join(machine.state, "t3-provider-homes", "codex");
  const claudeHome = join(machine.state, "t3-provider-homes", "claude");
  const isolatedHomes = sidecarEngineHomes(baseDir);
  publishDiagnosticHomes(codexHome, claudeHome, isolatedHomes);
  const peReleases = join(machine.state, "provider-tools", "codex", "releases");
  const resolveBinary = resolveCodexBinary(
    join(baseDir, "tools", "codex"),
    peReleases,
    process.env.PATH,
  ).pipe(Effect.provideService(FileSystem.FileSystem, fs));
  const initialCodex = yield* resolveBinary;
  let binaryPath = initialCodex?.path ?? "codex";
  const homes = yield* registerT3ProviderHomes({
    codexHome,
    claudeHome,
    sourceRoot: hostOwnership.sourceRoot,
    hostBaseUrl,
  });
  const direct = (engine: Lane["engine"]) =>
    laneRoute(engine, { gateway: "", credential: "subscription" });
  const defaultLane = defaultLaneKind.in(machine);
  const personalLanes = personalLanesKind.in(machine);
  const openSecret = openKeyFingerprint(machine).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
  let fingerprint: Effect.Success<typeof openSecret>;
  const savedSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(providerSettings));
  const savedKey = (instanceId: string, name: string) => {
    // The pinned T3 saves sensitive environment values outside its Settings document.
    const slot = `provider-env-${Buffer.from(instanceId).toString("base64url")}-${Buffer.from(name).toString("base64url")}.bin`;
    return fs.readFileString(join(baseDir, "userdata", "secrets", slot));
  };
  const keyFingerprint = Effect.fn("InferencePolicy.readKeyFingerprint")(
    function* (entry: LaneRoute, environment: unknown) {
      const {
        lane: { engine, pays },
        instanceId,
      } = entry;
      if (!fingerprint || (pays !== "firm-key" && pays !== "personal-key")) return;
      const name = laneKeyName[engine];
      const rows = Option.getOrUndefined(instanceEnvironment(environment))?.filter(
        (row) => row.name.toUpperCase() === name,
      );
      const row = rows?.length === 1 ? rows[0] : undefined;
      if (row?.name !== name || !row.valueRedacted || row.value) return;
      if (!(yield* fingerprint.isCurrent)) return;
      const raw = yield* savedKey(instanceId, name);
      if (raw.length < minimumInferenceKeyLength) return;
      const slot = `provider:evidence:${instanceId}:${name}`;
      const key = readCredential(slot, () => raw);
      let digest: ReturnType<typeof fingerprint.digest>;
      try {
        digest = fingerprint.digest(key);
      } finally {
        releaseCredential(slot, key);
      }
      if (pays === "firm-key") {
        const current = resolveKey(
          undefined,
          engine === "codex" ? "openai.api-key" : "anthropic.api-key",
          machine,
        );
        if ("value" in current && fingerprint.digest(current.value) === digest)
          return digest.slice(0, 16);
        return;
      }
      const receipt = Option.getOrUndefined(
        decodeFingerprintReceipt(
          yield* fs.readFileString(fingerprintKind.in(machine, engine).path),
        ),
      );
      if (
        receipt?.setupId === instanceId &&
        receipt.seedId === fingerprint.seedId &&
        receipt.digest === digest
      )
        return digest.slice(0, 16);
    },
    (effect) =>
      effect.pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.catchDefect(() => Effect.succeed(undefined)),
      ),
  );
  const engine = yield* openEngine({
    browserPolicy: "disable-browser",
    browserSend: runs,
    baseDir,
    lanes: [],
    retiredLanes: descriptions,
    diagnosticSecrets: () => diagnosticSecrets,
    savedSetupEvidence: (entry) =>
      fs.readFileString(join(baseDir, "userdata", "settings.json")).pipe(
        Effect.flatMap(savedSettings),
        Effect.flatMap(({ providerInstances }) =>
          Effect.gen(function* (): Effect.fn.Return<SavedSetupEvidence> {
            const saved = providerInstances[entry.instanceId];
            if (!saved) return unknownEvidence;
            const observedAt = yield* Clock.currentTimeMillis;
            const { lane, route } = entry;
            const env = Option.getOrUndefined(instanceEnvironment(saved?.environment)) ?? [];
            const setting = (name: string, value: string) =>
              env.filter((row) => row.name.toUpperCase() === name).length === 1 &&
              env.some((row) => row.name === name && row.value === value);
            const endpointWritten =
              lane.engine === "codex"
                ? Boolean(route.gateway || lane.pays !== "subscription") &&
                  asObject(saved?.config).launchArgs === codexLaneArgs(route)
                : !!route.gateway && setting("ANTHROPIC_BASE_URL", route.gateway);
            const fingerprint = safeKeyFingerprint(yield* keyFingerprint(entry, saved.environment));
            const configuredGatewayAuth =
              lane.engine === "codex"
                ? endpointWritten && !env.some((row) => row.name.toUpperCase() === "OPENAI_API_KEY")
                : setting("ANTHROPIC_AUTH_TOKEN", "x");
            return {
              source: "saved-settings",
              observedAt,
              destination: endpointWritten
                ? route.gateway
                  ? {
                      source: "host-configured",
                      kind: "gateway",
                      host: gatewayHostForAudit(new URL(route.gateway), diagnosticSecrets),
                      payer: "gateway-decides",
                    }
                  : { source: "host-configured", kind: "direct" }
                : unknownEvidence,
              credential:
                fingerprint !== "unknown"
                  ? { source: "host-configured", kind: laneKeyName[lane.engine], fingerprint }
                  : route.credential === "gateway-key" && configuredGatewayAuth
                    ? {
                        source: "host-configured",
                        kind: lane.engine === "codex" ? "no-api-key" : "gateway-placeholder",
                      }
                    : unknownEvidence,
            };
          }),
        ),
        Effect.timeout("2 seconds"),
        Effect.orElseSucceed(() => unknownEvidence),
        Effect.catchDefect(() => Effect.succeed(unknownEvidence)),
      ),
    readDefault: () => read(defaultLane),
    saveDefault: (choice) =>
      Effect.try({
        try: () => updateState(defaultLane, () => choice),
        catch: () => new InferencePolicyFailure({ operation: "write" }),
      }).pipe(Effect.asVoid),
    workspaceRoot: machine.agent,
    closeBrowser: browser && ((thread) => Effect.tryPromise(() => browser.closeThread(thread))),
    env: {
      PATH: [process.env.PATH, nativeClaudeBin()].filter(Boolean).join(delimiter),
      [T3_CONTEXT_SECRET_VARIABLE]: reveal(exchangeSecret),
    },
    bindRuns: (feed) =>
      attachRunBinding(feed, exchangeSecret).pipe(
        Effect.provideService(RunRegistry, runs),
        Effect.map(({ closePeRunAuthority }) => ({
          closePeRunAuthority: (ref) => Effect.sync(() => closePeRunAuthority(ref)),
        })),
      ),
  });
  const browserForcedOnByMachine = yield* checkEngineBrowserPolicy(
    engine.settings,
    engine.browserPolicyLocks,
  );
  const readSettings = () =>
    engine.settings.getSettings().pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(providerSettings)),
      Effect.tap((settings) =>
        Effect.sync(() =>
          publishDiagnosticHomes(codexHome, claudeHome, isolatedHomes, settings.providerInstances),
        ),
      ),
    );
  const writeInstance = (instanceId: string, instance: Schema.JsonObject & { driver: string }) =>
    engine.settings.updateSettings({
      patch: {},
      providerInstanceMutation: { operation: "upsert", instanceId, instance },
    });
  const removeInstance = (instanceId: string) =>
    engine.settings.updateSettings({
      patch: {},
      providerInstanceMutation: { operation: "remove", instanceId },
    });
  const refresh = (entry: LaneRoute) =>
    engine.providers.act(
      { kind: "refresh-provider", instanceId: entry.instanceId },
      driverFor[entry.lane.engine],
    );

  const configure = Effect.fn("InferencePolicy.configure")(function* (
    entry: LaneRoute,
    saved: Schema.JsonObject | undefined,
    key?: Secret,
  ) {
    const { lane, route, instanceId } = entry;
    const identity = identityKind.in(machine, instanceId);
    if (!(yield* fs.exists(identity.path)))
      yield* Effect.try({
        try: () => updateState(identity, (current) => current ?? lane),
        catch: () => new InferencePolicyFailure({ operation: "write" }),
      });
    const isCodex = lane.engine === "codex";
    const config = gatewayModelConfig(
      {
        ...asObject(saved?.config),
        ...(isCodex
          ? {
              setupMode: "existing",
              homePath: codexHome,
              binaryPath,
              launchArgs: codexLaneArgs(route),
            }
          : { homePath: claudeHome, launchArgs: homes.claudeLaunchArgs(route.gateway) }),
      },
      entry.gatewayRoute,
      entry.reading,
    );
    if (saved && JSON.stringify(config) === JSON.stringify(saved.config) && key === undefined)
      return false;
    const sqliteHome = join(sqliteRoot, instanceId);
    if (isCodex) yield* fs.makeDirectory(sqliteHome, { recursive: true });
    const env = {
      ...(isCodex ? { CODEX_SQLITE_HOME: sqliteHome } : {}),
      ...(!isCodex && route.gateway ? { ANTHROPIC_BASE_URL: route.gateway } : {}),
      ...(!isCodex && lane.pays === "gateway-key"
        ? {
            ANTHROPIC_AUTH_TOKEN: "x",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          }
        : {}),
    };
    yield* writeInstance(instanceId, {
      driver: driverFor[lane.engine],
      displayName: typeof saved?.displayName === "string" ? saved.displayName : entry.displayName,
      config,
      enabled: !entry.missingKey && saved?.enabled !== false,
      environment:
        key !== undefined || !saved
          ? [
              ...Object.entries(env).map(([name, value]) => ({ name, value })),
              ...(key !== undefined
                ? [{ name: laneKeyName[lane.engine], value: reveal(key), sensitive: true }]
                : []),
            ]
          : (saved.environment ?? []),
    });
    const seed = fingerprint;
    if (lane.pays === "personal-key" && key && seed)
      yield* Effect.try(() =>
        updateState(fingerprintKind.in(machine, lane.engine), () => ({
          setupId: instanceId,
          seedId: seed.seedId,
          digest: seed.digest(key),
        })),
      ).pipe(Effect.ignore);
    if (!saved)
      yield* (
        engine.providers.diagnostics?.event("setup-lifecycle", {
          act: "created",
          setupId: instanceId,
          engine: lane.engine,
          payer: lane.pays,
          route: lane.via.kind,
          gatewayRef: entry.gatewayRef,
          outcome: "applied",
        }) ?? Effect.void
      );
    return true;
  });

  // The pin evaluates per-project settings after the global instance switch. Pe owns both.
  const disableUnmanaged = Effect.fn("InferencePolicy.disableUnmanaged")(function* (
    providerInstances: typeof providerSettings.Type.providerInstances,
    projectSettingsOverrides: typeof providerSettings.Type.projectSettingsOverrides,
    accepted: ReadonlySet<string>,
  ) {
    for (const [id, instance] of Object.entries<Schema.JsonObject>({
      codex: { driver: "codex" },
      claudeAgent: { driver: "claudeAgent" },
      ...providerInstances,
    })) {
      if (!accepted.has(id) && instance.enabled !== false && typeof instance.driver === "string")
        yield* writeInstance(id, { ...instance, driver: instance.driver, enabled: false });
    }
    const disabledOverrides = Object.fromEntries(
      Object.entries(projectSettingsOverrides ?? {}).flatMap(([projectId, project]) => {
        const overrides = asObject(project.providerInstances);
        const disabled = Object.entries(overrides).flatMap(([id, value]) => {
          const override = asObject(value);
          return !accepted.has(id) && override.enabled === true
            ? [[id, { ...override, enabled: false }]]
            : [];
        });
        return disabled.length
          ? [
              [
                projectId,
                {
                  ...project,
                  providerInstances: { ...overrides, ...Object.fromEntries(disabled) },
                },
              ],
            ]
          : [];
      }),
    );
    if (Object.keys(disabledOverrides).length)
      yield* engine.settings.updateSettings({
        patch: { projectSettingsOverrides: disabledOverrides },
      });
  });

  const lastCatalog = new Map<string, GatewayReading>();
  const pendingRetirements = new Set<string>();
  const reconcileLanes = Effect.fn("InferencePolicy.reconcile")(function* (refreshNew?: LaneId) {
    if (!fingerprint || !(yield* fingerprint.isCurrent)) fingerprint = yield* openSecret;
    const seed = fingerprint;
    const savedPersonal = read(personalLanes);
    // Never retire a setup while the file that identifies its current key is unavailable.
    if (savedPersonal.kind === "unavailable") return;
    const personal = savedPersonal.kind === "ok" ? savedPersonal.value : {};
    const gateway = yield* Effect.result(policy.gateway());
    if (gateway._tag === "Failure") return;
    const { override, firm } = gateway.success;
    const { providerInstances, projectSettingsOverrides } = yield* readSettings();
    const currentSlots = new Set<string>();
    for (const [id, instance] of Object.entries(providerInstances)) {
      if (!managedInstance(id)) continue;
      for (const row of Option.getOrUndefined(instanceEnvironment(instance.environment)) ?? []) {
        if (
          !isCredentialName(row.name) ||
          row.name.toUpperCase() === "OPENAI_API_KEY" ||
          row.name.toUpperCase() === "ANTHROPIC_API_KEY" ||
          !row.value
        )
          continue;
        const slot = `provider:environment:${id}:${row.name}`;
        currentSlots.add(slot);
        readCredential(slot, () => row.value);
      }
    }
    for (const slot of providerSlots) {
      if (slot.startsWith("provider:environment:") && !currentSlots.has(slot)) {
        releaseCredential(slot);
        providerSlots.delete(slot);
      }
    }
    for (const slot of currentSlots) providerSlots.add(slot);
    const preferred = override === "direct" ? "" : override || firm;
    const gateways = [...new Set([preferred, firm].filter(Boolean))];
    for (const address of lastCatalog.keys()) {
      if (!gateways.includes(address)) lastCatalog.delete(address);
    }
    const readings = seed
      ? yield* Effect.forEach(
          gateways,
          (gateway) => readGatewayModels(gateway, seed.gatewayReference(gateway)),
          { concurrency: 2 },
        )
      : [];
    const gatewayLanes = gateways.flatMap((gateway, index) => {
      const reading = readings[index];
      if (reading) lastCatalog.set(gateway, reading);
      const known = reading ?? lastCatalog.get(gateway);
      return engines.flatMap((kind) =>
        (["subscription", "gateway-key"] as const).flatMap((credential) => {
          if (!seed) return [];
          const entry = {
            ...laneRoute(
              kind,
              { gateway, credential },
              seed.gatewaySetup(kind, credential, gateway),
            ),
            gatewayRef: seed.gatewayReference(gateway),
          };
          return known?.models.some(
            (row) =>
              row.endpoints?.includes(entry.gatewayRoute!.endpoint) &&
              row.requiresClientAuth === (credential === "subscription"),
          )
            ? [{ ...entry, ...(reading ? { reading } : {}) }]
            : [];
        }),
      );
    });
    const firmKeys = new Map<string, Secret>();
    const wanted = [
      ...gatewayLanes.filter(
        ({ route }) => route.gateway === preferred && route.credential === "subscription",
      ),
      ...engines.map(direct),
      ...(yield* Effect.forEach(engines, (kind) =>
        Effect.gen(function* () {
          const entry = laneRoute(
            kind,
            { gateway: "", credential: "personal-key" },
            personal[kind],
          );
          const env = Option.getOrUndefined(
            instanceEnvironment(providerInstances[entry.instanceId]?.environment),
          );
          const row = env?.find(({ name }) => name === laneKeyName[kind]);
          const stored = row?.valueRedacted
            ? yield* savedKey(entry.instanceId, laneKeyName[kind]).pipe(
                Effect.orElseSucceed(() => undefined),
              )
            : row?.value;
          const slot = `provider:personal:${kind}`;
          providerSlots.add(slot);
          if (row?.valueRedacted && stored === undefined)
            return { ...entry, unavailable: "saved-key-unreadable" as const };
          readCredential(slot, () => stored);
          return stored && stored.trim().length >= minimumInferenceKeyLength
            ? entry
            : laneRoute(kind, { gateway: "", credential: "personal-key" });
        }),
      )),
      ...gatewayLanes.filter(
        ({ route }) => route.gateway === preferred && route.credential === "gateway-key",
      ),
      ...engines.map((kind) => {
        const key = resolveKey(
          undefined,
          kind === "codex" ? "openai.api-key" : "anthropic.api-key",
          machine,
        );
        const value = "value" in key ? key.value : undefined;
        const revision = value ? seed?.firmSetup(kind, firmHome().root ?? "", value) : undefined;
        const entry = laneRoute(kind, { gateway: "", credential: "firm-key" }, revision);
        if (value && revision) {
          firmKeys.set(entry.instanceId, value);
        }
        return seed ? entry : { ...entry, unavailable: "saved-secret-unreadable" as const };
      }),
      ...gatewayLanes.filter(({ route }) => route.gateway !== preferred),
    ];
    const prior = engine.providers.lanes();
    if (!seed) {
      // Keep existing identities and settings while the secret cannot be read. Runtime routes
      // are blocked until Check again can derive and reconcile the current ids.
      const blocked = "saved-secret-unreadable" as const;
      const keep = [...savedIdentities.values()].filter(
        (identity) =>
          usesSeed(identity) &&
          (Object.hasOwn(providerInstances, identity.id) ||
            prior.some((entry) => entry.instanceId === identity.id)),
      );
      for (const identity of keep) {
        const placeholder = wanted.findIndex(
          ({ lane }) =>
            lane.engine === identity.engine &&
            lane.pays === "firm-key" &&
            !keep.some(({ id }) => id === lane.id),
        );
        if (identity.pays === "firm-key" && placeholder !== -1) wanted.splice(placeholder, 1);
        const previous = prior.find((entry) => entry.instanceId === identity.id);
        const fallback =
          identity.via.kind === "gateway"
            ? blockedGatewayLane(identity.engine, {
                gateway: preferred || firm || "https://unavailable.invalid",
                credential: identity.pays === "gateway-key" ? "gateway-key" : "subscription",
              })
            : laneRoute(identity.engine, { gateway: "", credential: "firm-key" });
        const route = {
          ...(previous ?? fallback),
          instanceId: identity.id,
          lane: identity,
          unavailable: blocked,
        };
        const existing = wanted.findIndex(({ instanceId }) => instanceId === identity.id);
        if (existing === -1) wanted.push(route);
        else wanted[existing] = route;
      }
      for (const kind of engines) {
        if (preferred && !keep.some(({ engine, via }) => engine === kind && via.kind === "gateway"))
          for (const credential of ["subscription", "gateway-key"] as const)
            wanted.push(blockedGatewayLane(kind, { gateway: preferred, credential }));
      }
    }
    const accepted = new Set<string>(wanted.map(({ instanceId }) => instanceId));
    if (!seed)
      for (const id of Object.keys(providerInstances)) if (managedInstance(id)) accepted.add(id);
    const kept = prior.filter(({ instanceId }) => accepted.has(instanceId));
    if (kept.length !== prior.length) engine.replaceLanes(kept);

    const privateHomes = (yield* fs.exists(sqliteRoot)) ? yield* fs.readDirectory(sqliteRoot) : [];
    const retiring = [...new Set([...Object.keys(providerInstances), ...privateHomes])].filter(
      (id) => seed && managedInstance(id) && !accepted.has(id),
    );
    const active = retiring.length ? yield* engine.activeInstances() : undefined;
    // An instance carrying admitted work belongs to the wanted set until that work drains.
    const draining = retiring.filter((id) => !active || active.has(id));
    for (const id of draining) {
      if (pendingRetirements.has(id)) continue;
      pendingRetirements.add(id);
      yield* (
        engine.providers.diagnostics?.event("setup-lifecycle", {
          act: "draining",
          setupId: id,
          cause: active ? "active-work" : "activity-unknown",
        }) ?? Effect.void
      );
    }
    for (const id of pendingRetirements) if (accepted.has(id)) pendingRetirements.delete(id);
    yield* disableUnmanaged(
      providerInstances,
      projectSettingsOverrides,
      new Set([...accepted, ...draining]),
    );
    for (const id of retiring) {
      if (draining.includes(id)) continue;
      if (Object.hasOwn(providerInstances, id)) yield* removeInstance(id);
      const privateHome = resolve(sqliteRoot, id);
      if (dirname(privateHome) === sqliteRoot)
        yield* fs.remove(privateHome, { recursive: true, force: true });
      pendingRetirements.delete(id);
      yield* (
        engine.providers.diagnostics?.event("setup-lifecycle", {
          act: "drained",
          setupId: id,
          outcome: "removed",
        }) ?? Effect.void
      );
    }
    const added: LaneRoute[] = [];
    for (const entry of wanted) {
      if (entry.unavailable) continue;
      const saved = providerInstances[entry.instanceId];
      const changed = yield* configure(
        entry,
        saved,
        saved ? undefined : firmKeys.get(entry.instanceId),
      );
      savedIdentities.set(entry.instanceId, entry.lane);
      if (
        (changed ||
          entry.instanceId === refreshNew ||
          !prior.some(
            ({ instanceId, unavailable }) => instanceId === entry.instanceId && !unavailable,
          )) &&
        !entry.missingKey &&
        saved?.enabled !== false
      )
        added.push(entry);
    }
    if (added.length || JSON.stringify(wanted) !== JSON.stringify(prior))
      engine.replaceLanes(
        wanted,
        added.map(({ instanceId }) => instanceId),
      );
    if (added.length)
      yield* Effect.forEach(added, (lane) => refresh(lane).pipe(Effect.ignore), {
        concurrency: 3,
      }).pipe(Effect.forkIn(scope));
  });
  yield* reconcileLanes();
  const claudeProviders = yield* withClaudeSetup(
    engine.providers,
    direct("claude").instanceId,
    claudeHome,
  );
  const codexSetup = yield* withCodexSetup(
    claudeProviders,
    direct("codex").instanceId,
    peReleases,
    initialCodex,
    resolveBinary,
    providerWrites,
    (path) => {
      binaryPath = path;
      return reconcileLanes();
    },
  );
  const providers = codexSetup.providers(
    yield* withNativeCodexAuth(
      claudeProviders,
      direct("codex").instanceId,
      codexHome,
      codexSetup.path,
    ),
  );
  const setKey = Effect.fn("InferencePolicy.setKey")(function* (lane: LaneRoute, value?: Secret) {
    if (lane.lane.pays !== "personal-key")
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    const kind = lane.lane.engine;
    if (value && reveal(value).length < minimumInferenceKeyLength)
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    const revision = value && reveal(value) ? randomPersonalRevision() : undefined;
    const replacement = revision
      ? laneRoute(kind, { gateway: "", credential: "personal-key" }, revision)
      : undefined;
    if (read(personalLanes).kind === "unavailable")
      return yield* new InferencePolicyFailure({ operation: "read" });
    if (replacement && value) {
      yield* configure(replacement, undefined, value);
    }
    yield* Effect.try({
      try: () => updateState(personalLanes, (current) => ({ ...current, [kind]: revision })),
      catch: () => new InferencePolicyFailure({ operation: "write" }),
    });
    const slot = `provider:personal:${kind}`;
    providerSlots.add(slot);
    readCredential(slot, () => (replacement && value ? reveal(value) : undefined));
    yield* reconcileLanes(replacement?.instanceId);
  });

  return {
    ...engine,
    reconcile: () => providerWrites.withPermitsIfAvailable(1)(reconcileLanes()),
    providers: {
      ...providers,
      browserForcedOnByMachine,
      lanes: engine.providers.lanes,
      forgetSend: engine.providers.forgetSend,
      diagnostics: engine.providers.diagnostics,
      providerWrites,
      inference: {
        gateway: policy.gateway,
        setGateway: (value: string) =>
          providerWrites.withPermit(
            policy.setGateway(value).pipe(Effect.andThen(reconcileLanes())),
          ),
        setKey,
        keyFingerprint,
        retryUnavailable: () => reconcileLanes(),
      },
    },
  };
});
