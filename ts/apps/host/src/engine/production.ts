import { LaneChoice, LaneIdentity, type Lane, type LaneId } from "@pe/agent-contracts/pea-session";
import { randomBytes, randomUUID } from "node:crypto";
import { delimiter, dirname, join, resolve } from "node:path";
import { Clock, Effect, FileSystem, Option, Schema, Semaphore } from "effect";
import { z } from "zod";
import { keyForRole, sharedKeysAsync } from "@pe/host-contracts/shared-keys";
import {
  homeKind,
  note,
  read,
  readHomeAsync,
  sha256Hex,
  stateKind,
  writeState,
} from "@pe/host-contracts/kinds";
import { firmHomeAsync } from "@pe/host-contracts/product-paths";
import { productPathNames } from "@pe/host-contracts/contracts";
import { T3_CONTEXT_SECRET_VARIABLE } from "@pe/runtime/context";
import { hostOwnership, hostState } from "../host-ownership.ts";
import { RunRegistry } from "../run-registry.ts";
import { codexLaneArgs, laneKeyName, registerT3ProviderHomes } from "../t3-provider-homes.ts";
import { openEngine } from "./engine.ts";
import { laneRoute, subscriptionSource, type LaneRoute } from "./lanes.ts";
import { attachRunBinding } from "./run-binding.ts";
import { nativeClaudeBin, withClaudeSetup } from "./claude-setup.ts";
import { codexCandidates, withCodexSetup } from "./codex-setup.ts";
import { AgentSettingsRefusal } from "./agent-settings.ts";
import {
  gatewayModelConfig,
  type GatewayModelReader,
  type GatewayReading,
} from "./gateway-models.ts";
import { withNativeCodexAuth, type ProviderRuntime } from "./provider-wire.ts";
import { gatewayReference } from "./diagnostic.ts";
import { makeEngineProgram, programsOnPath } from "./programs.ts";
import { GatewaySaveDeadline, SettingsWriteTimeout, withSettingsWrite } from "./settings-write.ts";
import { programPathSettings } from "./program-path-settings.ts";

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
  place: () => "Default for new chats",
  segments: () => ["agent-default-lane.json"],
});

class InferencePolicyFailure extends Schema.TaggedError<InferencePolicyFailure>()(
  "InferencePolicyFailure",
  { operation: Schema.Literals(["read", "write"]) },
) {}

const inferencePolicy = (machine: ReturnType<typeof hostState>) => ({
  gateway: (firmRoot?: string | null) =>
    Effect.tryPromise({
      try: async (signal) => {
        const override = read(gatewayOverrideKind.in(machine));
        const root = firmRoot === undefined ? (await firmHomeAsync(signal)).root : firmRoot;
        const firm = root
          ? await readHomeAsync(firmGatewayKind.in({ root, tier: "firm", machine }), signal)
          : undefined;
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
      catch: () => new InferencePolicyFailure({ operation: "read" }),
    }),
  setGateway: Effect.fn("InferencePolicy.setGateway")(function* (input: string) {
    const value = input.trim();
    const gateway = value === "direct" || value === "" ? value : normalizeGateway(value);
    if (gateway === undefined) return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    yield* Effect.try({
      try: () => writeState(gatewayOverrideKind.in(machine), JSON.stringify({ gateway })),
      catch: () => new InferencePolicyFailure({ operation: "write" }),
    });
  }),
});

const personalLanesKind = stateKind({
  schema: z.object({ codex: z.string().uuid().optional(), claude: z.string().uuid().optional() }),
  place: () => "Personal inference key references",
  segments: () => ["agent-personal-lanes.json"],
});

const decodeObject = Schema.decodeUnknownOption(Schema.JsonObject);
const asObject = (value: unknown) => Option.getOrUndefined(decodeObject(value)) ?? {};
const engines = ["codex", "claude"] as const;
const driverFor = { codex: "codex", claude: "claudeAgent" } as const;
const managedInstance = (id: string) => /^pea-[a-f0-9]{60}$/.test(id);
const decodeIdentity = Schema.decodeUnknownEffect(Schema.fromJsonString(LaneIdentity));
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

export const openHostEngine = Effect.fn("T3Engine.openHost")(function* (
  hostBaseUrl: string,
  readGatewayModels: GatewayModelReader,
) {
  const machine = hostState();
  const runs = yield* RunRegistry;
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const providerWrites = yield* Semaphore.make(1);
  const engineActs = { codex: yield* Semaphore.make(1), claude: yield* Semaphore.make(1) };
  const policy = inferencePolicy(machine);
  const baseDir = join(machine.state, "t3");
  const sqliteRoot = resolve(baseDir, "lane-state");
  const identityRoot = join(baseDir, "provider-identities");
  const exchangeSecret = randomBytes(32).toString("base64url");
  // Keep retired credentials in the filter while their old engine processes may still report.
  const diagnosticSecrets = new Set([exchangeSecret]);
  yield* fs.makeDirectory(identityRoot, { recursive: true });
  const descriptions = yield* Effect.forEach(
    (yield* fs.readDirectory(identityRoot)).filter(managedInstance),
    (id) => fs.readFileString(join(identityRoot, id)).pipe(Effect.flatMap(decodeIdentity)),
  );
  const knownFirmSetups = new Map(
    descriptions.filter(({ pays }) => pays === "firm-key").map((lane) => [lane.id, lane]),
  );
  const codexHome = join(machine.state, "t3-provider-homes", "codex");
  const claudeHome = join(machine.state, "t3-provider-homes", "claude");
  const peReleases = join(machine.state, "provider-tools", "codex", "releases");
  const claudePath = [process.env.PATH, nativeClaudeBin()].filter(Boolean).join(delimiter);
  const programs = {
    codex: yield* makeEngineProgram(
      codexCandidates(join(baseDir, "tools", "codex"), peReleases, process.env.PATH),
    ),
    claude: yield* makeEngineProgram(Effect.succeed(programsOnPath("claude", claudePath))),
  };
  const program = (name: Lane["engine"]) => programs[name].read();
  const binary = (name: Lane["engine"]) => {
    const found = program(name);
    return "path" in found ? found.path : name;
  };
  const homes = yield* registerT3ProviderHomes({
    codexHome,
    claudeHome,
    sourceRoot: hostOwnership.sourceRoot,
    hostBaseUrl,
  });
  const direct = (engine: Lane["engine"]) =>
    laneRoute(engine, { gateway: "", credential: "subscription" });
  // The last good catalog keeps route identities through an outage. Only the current observation
  // can certify reachability or advertise models.
  const gatewayCatalogs = new Map<
    string,
    { current: GatewayReading | undefined; lastGood: GatewayReading | undefined }
  >();
  const gatewayReading = (address: string) => gatewayCatalogs.get(address)?.current;
  const defaultLane = defaultLaneKind.in(machine);
  const savedDefault = yield* Effect.sync(() => read(defaultLane));
  const personalLanes = personalLanesKind.in(machine);
  const savedPersonal = yield* Effect.sync(() => read(personalLanes));
  if (savedPersonal.kind !== "ok" && savedPersonal.kind !== "missing")
    return yield* new InferencePolicyFailure({
      operation: "read",
    });
  let personal = savedPersonal.kind === "ok" ? savedPersonal.value : {};
  const engine = yield* openEngine({
    baseDir,
    lanes: [],
    program,
    hasProgramCandidate: (name) => programs[name].hasCandidate(),
    gatewayReading,
    verifyProgram: (name): Effect.Effect<unknown, unknown> => verifyProgram(name, true),
    retiredLanes: descriptions,
    diagnosticSecrets: () => diagnosticSecrets,
    ...(savedDefault.kind === "ok" ? { defaultChoice: savedDefault.value } : {}),
    saveDefault: (choice) =>
      Effect.try({
        try: () => writeState(defaultLane, JSON.stringify(choice)),
        catch: () => new InferencePolicyFailure({ operation: "write" }),
      }),
    workspaceRoot: machine.agent,
    env: {
      PATH: claudePath,
      [T3_CONTEXT_SECRET_VARIABLE]: exchangeSecret,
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
  const pathSettings = programPathSettings(engine.settings, engine.providers.diagnostics!);
  const settings = { ...engine.settings, updateSettings: pathSettings.update };
  const readSettings = () =>
    engine.settings
      .getSettings()
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(providerSettings)));
  const writeInstance = (instanceId: string, instance: Schema.JsonObject & { driver: string }) =>
    settings.updateSettings({
      patch: {},
      providerInstanceMutation: { operation: "upsert", instanceId, instance },
    });
  const removeInstance = (instanceId: string) =>
    settings.updateSettings({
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
    key?: string,
  ) {
    const { lane, route, instanceId } = entry;
    const identity = identityKind.in(machine, instanceId);
    if (!(yield* fs.exists(identity.path)))
      yield* Effect.try({
        try: () => writeState(identity, JSON.stringify(lane)),
        catch: () => new InferencePolicyFailure({ operation: "write" }),
      });
    if (lane.pays === "firm-key") knownFirmSetups.set(lane.id, lane);
    if (key) diagnosticSecrets.add(key);
    const isCodex = lane.engine === "codex";
    const selected = program(lane.engine);
    const config = gatewayModelConfig(
      {
        ...asObject(saved?.config),
        ...(isCodex
          ? {
              setupMode: "existing",
              homePath: codexHome,
              ...(!saved && selected.state === "selected" ? { binaryPath: selected.path } : {}),
              launchArgs: codexLaneArgs(route),
            }
          : {
              homePath: claudeHome,
              ...(!saved && selected.state === "selected" ? { binaryPath: selected.path } : {}),
              launchArgs: homes.claudeLaunchArgs(route.gateway),
            }),
      },
      entry.gatewayRoute,
      gatewayReading(route.gateway),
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
                ? [{ name: laneKeyName[lane.engine], value: key, sensitive: true }]
                : []),
            ]
          : (saved.environment ?? []),
    });
    if (!saved)
      yield* (
        engine.providers.diagnostics?.event("setup-lifecycle", {
          act: "created",
          setupId: instanceId,
          engine: lane.engine,
          payer: lane.pays,
          route: lane.via.kind,
          gatewayRef: route.gateway ? gatewayReference(route.gateway) : undefined,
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
      yield* settings.updateSettings({
        patch: { projectSettingsOverrides: disabledOverrides },
      });
  });

  const pendingRetirements = new Set<string>();
  const reconcileLanes = Effect.fn("InferencePolicy.reconcile")(function* (refreshNew?: LaneId) {
    const { providerInstances, projectSettingsOverrides } = yield* readSettings();
    const { root: firmRoot } = yield* Effect.promise(firmHomeAsync);
    const { override, firm } = yield* policy.gateway(firmRoot);
    const preferred = override === "direct" ? "" : override || firm;
    const gateways = [...new Set([preferred, firm].filter(Boolean))];
    for (const address of gatewayCatalogs.keys()) {
      if (!gateways.includes(address)) gatewayCatalogs.delete(address);
    }
    const readings = yield* Effect.forEach(gateways, readGatewayModels, { concurrency: 2 });
    let gatewayChanged = false;
    const gatewayLanes = gateways.flatMap((gateway, index) => {
      const reading = readings[index];
      const previous = gatewayCatalogs.get(gateway);
      const known = reading ?? previous?.lastGood;
      if (reading !== previous?.current) {
        gatewayChanged ||= JSON.stringify(reading) !== JSON.stringify(previous?.current);
        gatewayCatalogs.set(gateway, { current: reading, lastGood: known });
      }
      return engines.flatMap((kind) =>
        (["subscription", "gateway-key"] as const).flatMap((credential) => {
          const entry = laneRoute(kind, { gateway, credential });
          return known?.models.some(
            (row) =>
              row.endpoints?.includes(entry.gatewayRoute!.endpoint) &&
              row.requiresClientAuth === (credential === "subscription"),
          )
            ? [entry]
            : [];
        }),
      );
    });
    const prior = engine.providers.lanes();
    const privateHomes = (yield* fs.exists(sqliteRoot)) ? yield* fs.readDirectory(sqliteRoot) : [];
    const sharedKeys = yield* Effect.promise((signal) =>
      sharedKeysAsync(machine, firmRoot, signal),
    );
    const firmKeys = new Map<string, string>();
    const wanted = [
      ...gatewayLanes.filter(
        ({ route }) => route.gateway === preferred && route.credential === "subscription",
      ),
      ...engines.map(direct),
      ...engines.map((kind) => {
        const entry = laneRoute(kind, { gateway: "", credential: "personal-key" }, personal[kind]);
        const env = Option.getOrUndefined(
          instanceEnvironment(providerInstances[entry.instanceId]?.environment),
        );
        return env?.some(
          ({ name, value, valueRedacted }) =>
            name === laneKeyName[kind] && (value || valueRedacted),
        )
          ? entry
          : laneRoute(kind, { gateway: "", credential: "personal-key" });
      }),
      ...gatewayLanes.filter(
        ({ route }) => route.gateway === preferred && route.credential === "gateway-key",
      ),
      ...engines.flatMap((kind) => {
        const key = keyForRole(
          sharedKeys,
          kind === "codex" ? "openai.api-key" : "anthropic.api-key",
        );
        if ("refused" in key && key.refused !== "no-shared-key") {
          const retained = [...knownFirmSetups.values()].filter(
            (lane) =>
              lane.engine === kind &&
              (Object.hasOwn(providerInstances, lane.id) || privateHomes.includes(lane.id)) &&
              !prior.some((entry) => entry.instanceId === lane.id && entry.missingKey) &&
              lane.id !== laneRoute(kind, { gateway: "", credential: "firm-key" }).instanceId,
          );
          if (retained.length || key.refused === "keys-unreadable") {
            const empty = laneRoute(kind, { gateway: "", credential: "firm-key" });
            return retained.length
              ? retained.map((lane) => ({
                  ...empty,
                  lane,
                  instanceId: lane.id,
                  missingKey: false,
                  firmKeyUnreadable: true as const,
                }))
              : [{ ...empty, firmKeyUnreadable: true as const }];
          }
        }
        const value = "value" in key ? key.value : undefined;
        const entry = laneRoute(
          kind,
          { gateway: "", credential: "firm-key" },
          value ? sha256Hex(JSON.stringify([firmRoot, value])) : undefined,
        );
        if (value) {
          firmKeys.set(entry.instanceId, value);
          diagnosticSecrets.add(value);
        }
        return [entry];
      }),
      ...gatewayLanes.filter(({ route }) => route.gateway !== preferred),
    ].map((entry) =>
      entry.lane.pays === "subscription"
        ? {
            ...entry,
            subscriptionHome: entry.lane.engine === "codex" ? codexHome : claudeHome,
          }
        : entry,
    );
    const accepted = new Set<string>(wanted.map(({ instanceId }) => instanceId));
    const kept = prior.filter(({ instanceId }) => accepted.has(instanceId));
    if (kept.length !== prior.length) engine.replaceLanes(kept);

    const retiring = [...new Set([...Object.keys(providerInstances), ...privateHomes])].filter(
      (id) => managedInstance(id) && !accepted.has(id),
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
      const saved = providerInstances[entry.instanceId];
      if (entry.firmKeyUnreadable && !saved) continue;
      const changed = yield* configure(
        entry,
        saved,
        saved ? undefined : firmKeys.get(entry.instanceId),
      );
      if (
        (changed ||
          entry.instanceId === refreshNew ||
          !prior.some(({ instanceId }) => instanceId === entry.instanceId)) &&
        !entry.missingKey &&
        saved?.enabled !== false
      )
        added.push(entry);
    }
    if (gatewayChanged || added.length || JSON.stringify(wanted) !== JSON.stringify(prior))
      engine.replaceLanes(
        wanted,
        added.map(({ instanceId }) => instanceId),
      );
  });
  const applyProgramPath = Effect.fn("InferencePolicy.applyProgramPath")(function* (
    name: Lane["engine"],
    path: string | undefined,
    applied: () => void,
  ) {
    yield* withSettingsWrite(
      providerWrites,
      Effect.gen(function* () {
        const routes = engine.providers.lanes();
        const siblings = routes.filter(({ lane }) => lane.engine === name);
        const changed = yield* pathSettings.apply(
          name,
          siblings.map(({ instanceId }) => instanceId),
          path,
        );
        const enabled = changed
          ? siblings.filter(
              ({ missingKey, firmKeyUnreadable }) => !missingKey && !firmKeyUnreadable,
            )
          : [];
        if (enabled.length)
          engine.replaceLanes(
            routes,
            enabled.map(({ instanceId }) => instanceId),
          );
        applied();
      }),
    );
  });
  const verifyProgram = (name: Lane["engine"], force: boolean) =>
    programs[name].verify(
      force,
      (selected, _checking, applied) => applyProgramPath(name, selected.path, applied),
      () => engine.programChanged(name),
      () => applyProgramPath(name, undefined, () => {}),
    );
  const checkPrograms = () =>
    Effect.forEach(engines, (name) => verifyProgram(name, false), {
      concurrency: 2,
    });
  yield* withSettingsWrite(providerWrites, reconcileLanes());
  yield* checkPrograms();
  let nextAccountCheck = (yield* Clock.currentTimeMillis) + 60_000;
  const refreshAccounts = Effect.fn("InferencePolicy.refreshAccounts")(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now < nextAccountCheck) return;
    nextAccountCheck = now + 60_000;
    const routes = engine.providers.lanes();
    yield* Effect.forEach(
      routes.filter(
        (route) =>
          engine.providers.engineInstallation(route.lane.engine).state === "installed" &&
          subscriptionSource(route, routes) === route.instanceId,
      ),
      (route) => refresh(route).pipe(Effect.ignore),
      { concurrency: 2 },
    ).pipe(Effect.forkIn(scope));
  });
  const verifyInstalled = Effect.fn("InferencePolicy.verifyInstalled")(function* (
    name: Lane["engine"],
  ) {
    yield* verifyProgram(name, true);
    yield* refresh(direct(name)).pipe(Effect.ignore);
    yield* pathSettings.confirm();
    return engine.providers.engineInstallation(name);
  });
  const claudeProviders = yield* withClaudeSetup(
    engine.providers,
    direct("claude").instanceId,
    claudeHome,
    () => binary("claude"),
    () => verifyInstalled("claude").pipe(Effect.map((report) => report.state === "installed")),
  );
  const codexSetup = yield* withCodexSetup(
    claudeProviders,
    direct("codex").instanceId,
    peReleases,
    () => program("codex"),
    () =>
      verifyInstalled("codex").pipe(
        Effect.map((report) => {
          if (report.state !== "installed" || !report.version) return;
          const selection = program("codex");
          return {
            version: report.version,
            managed:
              selection.state === "selected" &&
              selection.source === "pe" &&
              selection.version === report.version,
          };
        }),
      ),
  );
  const providers = codexSetup.providers(
    yield* withNativeCodexAuth(claudeProviders, direct("codex").instanceId, codexHome, () =>
      binary("codex"),
    ),
  );
  const setKey = Effect.fn("InferencePolicy.setKey")(function* (lane: LaneRoute, key?: string) {
    if (lane.lane.pays !== "personal-key")
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    const kind = lane.lane.engine;
    const value = key?.trim();
    const revision = value ? randomUUID() : undefined;
    const replacement = value
      ? laneRoute(kind, { gateway: "", credential: "personal-key" }, revision)
      : undefined;
    if (replacement && value) {
      yield* configure(replacement, undefined, value);
    }
    const next = { ...personal, [kind]: revision };
    yield* Effect.try({
      try: () => writeState(personalLanes, JSON.stringify(next)),
      catch: () => new InferencePolicyFailure({ operation: "write" }),
    });
    personal = next;
    yield* reconcileLanes(replacement?.instanceId);
  });

  return {
    ...engine,
    settings,
    reconcile: () =>
      checkPrograms().pipe(
        Effect.andThen(refreshAccounts()),
        Effect.andThen(withSettingsWrite(providerWrites, reconcileLanes())),
      ),
    providers: {
      ...providers,
      lanes: engine.providers.lanes,
      subscriptionAccount: engine.providers.subscriptionAccount,
      forgetSend: engine.providers.forgetSend,
      diagnostics: engine.providers.diagnostics,
      providerWrites: (act, entry) => {
        switch (act.kind) {
          case "enable-provider":
          case "name-provider":
          case "set-environment":
          case "remove-environment":
          case "field":
            return providerWrites;
          default:
            return engineActs[entry.lane.engine];
        }
      },
      act: (act, driver) => {
        const name = driver === driverFor.codex ? "codex" : "claude";
        if (act.kind === "refresh-provider")
          return Effect.gen(function* () {
            const entry = engine.providers
              .lanes()
              .find(({ instanceId }) => instanceId === act.instanceId);
            if (entry?.firmKeyUnreadable)
              yield* withSettingsWrite(providerWrites, reconcileLanes(entry.instanceId));
            yield* verifyProgram(name, true);
          }).pipe(
            Effect.flatMap(() => {
              const routes = engine.providers.lanes();
              const entry = routes.find(({ instanceId }) => instanceId === act.instanceId);
              if (!entry || entry.firmKeyUnreadable || entry.missingKey) return Effect.void;
              const account = subscriptionSource(entry, routes);
              return Effect.all(
                [
                  providers.act(act, driver),
                  ...(account && account !== act.instanceId
                    ? [providers.act({ ...act, instanceId: account }, driver)]
                    : []),
                ],
                { concurrency: 2 },
              );
            }),
            Effect.andThen(pathSettings.confirm()),
          );
        if (act.kind === "update-runtime" || act.kind === "remove-installation")
          return providers.act(act, driver).pipe(Effect.tap(() => verifyProgram(name, true)));
        return providers.act(act, driver);
      },
      inference: {
        gateway: policy.gateway,
        gatewayReading: (address) => Effect.sync(() => gatewayReading(address)),
        setGateway: (value: string) =>
          Effect.suspend(() => {
            let committed = false;
            return withSettingsWrite(
              providerWrites,
              policy.setGateway(value).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    committed = true;
                  }),
                ),
                Effect.andThen(reconcileLanes()),
              ),
            ).pipe(
              Effect.catchIf(
                (error) => error instanceof SettingsWriteTimeout,
                () => new GatewaySaveDeadline({ committed }),
              ),
            );
          }),
        setKey,
      },
    } satisfies ProviderRuntime,
  };
});
