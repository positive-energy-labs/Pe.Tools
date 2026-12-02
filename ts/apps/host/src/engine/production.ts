import { LaneChoice, LaneIdentity, type Lane, type LaneId } from "@pe/agent-contracts/pea-session";
import { randomBytes, randomUUID } from "node:crypto";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { Clock, Effect, FileSystem, Option, Schedule, Schema, Semaphore } from "effect";
import { z } from "zod";
import { keyForRole, sharedKeysAsync } from "@pe/host-contracts/shared-keys";
import {
  read,
  stateValue,
  readState,
  sha256Hex,
  stateKind,
  updateState,
} from "@pe/host-contracts/kinds";
import { firmHome } from "@pe/host-contracts/product-paths";
import { gatewayOverrideKind, normalizeGateway, readGatewaySettings } from "./gateway-settings.ts";
import { T3_CONTEXT_SECRET_VARIABLE } from "@pe/runtime/context";
import { hostOwnership, hostState } from "../host-ownership.ts";
import { RunRegistry } from "../run-registry.ts";
import { ChatBrowser } from "../chat-browser.ts";
import { checkEngineBrowserPolicy } from "./browser-policy.ts";
import { codexLaneArgs, laneKeyName, registerT3ProviderHomes } from "../t3-provider-homes.ts";
import { openEngine } from "./engine.ts";
import { laneRoute, subscriptionSource, type EngineInstallation, type LaneRoute } from "./lanes.ts";
import { attachRunBinding } from "./run-binding.ts";
import { nativeClaudeBin, withClaudeSetup } from "./claude-setup.ts";
import { makeManagedCodex, withCodexSetup } from "./codex-setup.ts";
import { AgentSettingsRefusal } from "./agent-settings.ts";
import {
  gatewayModelConfig,
  type GatewayModelReader,
  type GatewayReading,
} from "./gateway-models.ts";
import { withNativeCodexAuth, type ProviderRuntime } from "./provider-wire.ts";
import { engineDiagnostics, gatewayReference } from "./diagnostic.ts";
import { freshWindowsPath, mergePath, resolveEngineProgram, validPath } from "./engine-path.ts";
import { sidecarEngineHomes, sidecarEnvironment } from "./sidecar.ts";
import { GatewaySaveDeadline, SettingsWriteTimeout, withSettingsWrite } from "./settings-write.ts";
import { publishDiagnosticHomes } from "./diagnostics-homes.ts";
import { makeProgramProbe } from "./program-probe.ts";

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
  gateway: (root = firmHome().root) =>
    Effect.try({
      try: () => readGatewaySettings(machine, root),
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
  schema: z.object({ codex: z.string().uuid().optional(), claude: z.string().uuid().optional() }),
  place: () => "Personal inference key references",
  segments: () => ["agent-personal-lanes.json"],
  onInvalid: "keep",
});

const programBinding = z.object({
  source: z.enum(["discovered", "chosen"]),
  path: z.string().refine(isAbsolute).refine(validPath),
});
const programBindingsKind = stateKind({
  schema: z.object({ codex: programBinding.optional(), claude: programBinding.optional() }),
  place: () => "Engine executable bindings",
  segments: () => ["agent-programs.json"],
});

const decodeObject = Schema.decodeUnknownOption(Schema.JsonObject);
const asObject = (value: unknown) => Option.getOrUndefined(decodeObject(value)) ?? {};
const engines = ["codex", "claude"] as const;
const driverFor = { codex: "codex", claude: "claudeAgent" } as const;
const managedInstance = (id: string) => /^pea-[a-f0-9]{60}$/.test(id);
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
  const browser = Option.getOrUndefined(yield* Effect.serviceOption(ChatBrowser));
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
  const descriptions = (yield* fs.readDirectory(identityRoot))
    .filter(managedInstance)
    .flatMap((id) => {
      const file = identityKind.in(machine, id);
      const record = stateValue(
        readState(file.path, (bytes) => {
          const identity = Schema.decodeUnknownSync(Schema.fromJsonString(LaneIdentity))(
            bytes.toString("utf8"),
          );
          if (identity.id !== id) throw Error("Engine setup identity does not match its address");
          return identity;
        }),
      );
      return record ? [record] : [];
    });
  const knownFirmSetups = new Map(
    descriptions.filter(({ pays }) => pays === "firm-key").map((lane) => [lane.id, lane]),
  );
  const codexHome = join(machine.state, "t3-provider-homes", "codex");
  const claudeHome = join(machine.state, "t3-provider-homes", "claude");
  const probeProgram = yield* makeProgramProbe();
  const managedCodex = yield* makeManagedCodex(
    join(machine.state, "provider-tools", "codex"),
    probeProgram,
  );
  const enginePath = mergePath(
    dirname(managedCodex.binary),
    yield* freshWindowsPath(),
    nativeClaudeBin(),
  );
  if (!validPath(enginePath))
    yield* engineDiagnostics.event("engine-path", {
      outcome: "registry-rejected",
      value: "startup",
    });
  const path = validPath(enginePath) ? enginePath : (process.env.PATH ?? "");
  const sidecarEnv = { PATH: path, [T3_CONTEXT_SECRET_VARIABLE]: exchangeSecret };
  const programEnv = sidecarEnvironment(baseDir, sidecarEnv);
  const unresolved = (name: Lane["engine"]) => join(baseDir, "unresolved-programs", name + ".exe");
  const programBindings = programBindingsKind.in(machine);
  const defaults = { codex: unresolved("codex"), claude: unresolved("claude") };
  const installations: Record<Lane["engine"], EngineInstallation> = {
    codex: { state: "checking" },
    claude: { state: "checking" },
  };
  const codexEnv = {
    ...programEnv,
    PATH: path
      .split(delimiter)
      .filter((directory) => directory !== dirname(managedCodex.binary))
      .join(delimiter),
  };
  const readProgram = Effect.fn("InferencePolicy.readProgram")(function* (
    name: Lane["engine"],
    choice: z.infer<typeof programBinding> | undefined,
  ) {
    const discovered = choice?.source !== "chosen";
    const path = discovered
      ? name === "codex" && (yield* managedCodex.ensureActive(true))
        ? managedCodex.binary
        : ((yield* resolveEngineProgram(name, name === "codex" ? codexEnv : programEnv)) ??
          unresolved(name))
      : choice.path;
    const version = yield* probeProgram(name, path, programEnv);
    return {
      binding: { source: discovered ? ("discovered" as const) : ("chosen" as const), path },
      reading: version ? { state: "installed" as const, version } : { state: "missing" as const },
    };
  });
  const isolatedHomes = sidecarEngineHomes(baseDir);
  publishDiagnosticHomes(codexHome, claudeHome, isolatedHomes);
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
  const personalLanes = personalLanesKind.in(machine);
  const engine = yield* openEngine({
    browserPolicy: "disable-browser",
    browserSend: runs,
    baseDir,
    lanes: [],
    gatewayReading,
    programInstallation: (name) => installations[name],
    retiredLanes: descriptions,
    diagnosticSecrets: () => diagnosticSecrets,
    readDefault: () => read(defaultLane),
    saveDefault: (choice) =>
      Effect.try({
        try: () => updateState(defaultLane, () => choice),
        catch: () => new InferencePolicyFailure({ operation: "write" }),
      }).pipe(Effect.asVoid),
    workspaceRoot: machine.agent,
    closeBrowser: browser && ((thread) => Effect.tryPromise(() => browser.closeThread(thread))),
    env: sidecarEnv,
    bindRuns: (feed) =>
      attachRunBinding(feed, exchangeSecret, (thread) =>
        Effect.sync(() => {
          console.warn(`Claude did not connect to Pea within 15 seconds for thread ${thread}.`);
        }),
      ).pipe(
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
  const refresh = (entry: LaneRoute) => engine.refreshProvider(entry.instanceId);
  const configuredBinary = (instance: Schema.JsonObject | undefined) => {
    const value = asObject(instance?.config).binaryPath;
    return typeof value === "string" ? value : undefined;
  };
  const authBinary = (name: Lane["engine"]) =>
    readSettings().pipe(
      Effect.map(({ providerInstances }) =>
        configuredBinary(providerInstances[direct(name).instanceId]),
      ),
    );

  const configure = Effect.fn("InferencePolicy.configure")(function* (
    entry: LaneRoute,
    saved: Schema.JsonObject | undefined,
    key?: string,
    binaryPath = defaults[entry.lane.engine],
  ) {
    const { lane, route, instanceId } = entry;
    const identity = identityKind.in(machine, instanceId);
    if (!(yield* fs.exists(identity.path)))
      yield* Effect.try({
        try: () => updateState(identity, () => lane),
        catch: () => new InferencePolicyFailure({ operation: "write" }),
      });
    if (lane.pays === "firm-key") knownFirmSetups.set(lane.id, lane);
    if (key) diagnosticSecrets.add(key);
    const isCodex = lane.engine === "codex";
    const config = gatewayModelConfig(
      {
        ...asObject(saved?.config),
        binaryPath,
        ...(isCodex
          ? {
              setupMode: "existing",
              homePath: codexHome,
              launchArgs: codexLaneArgs(route),
            }
          : {
              homePath: claudeHome,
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
      yield* engine.settings.updateSettings({
        patch: { projectSettingsOverrides: disabledOverrides },
      });
  });

  const pendingRetirements = new Set<string>();
  const reconcileLanes = Effect.fn("InferencePolicy.reconcile")(function* (
    refreshNew?: LaneId,
    install?: { name: Lane["engine"]; discover: boolean; expected?: string },
  ) {
    const savedPersonal = read(personalLanes);
    // Never retire a setup while the file that identifies its current key is unavailable.
    if (savedPersonal.kind === "unavailable") return;
    const personal = savedPersonal.kind === "ok" ? savedPersonal.value : {};
    const { root: firmRoot } = yield* Effect.sync(() => firmHome());
    const gateway = yield* Effect.result(policy.gateway(firmRoot));
    if (gateway._tag === "Failure") return;
    const { override, firm } = gateway.success;
    const { providerInstances, projectSettingsOverrides } = yield* readSettings();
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
    const savedPrograms = read(programBindings);
    if (savedPrograms.kind === "unavailable") return;
    const priorPrograms = savedPrograms.kind === "ok" ? savedPrograms.value : {};
    const choice = (name: Lane["engine"]) =>
      install?.discover && install.name === name ? undefined : priorPrograms[name];
    const programs = yield* Effect.all(
      {
        codex: readProgram("codex", choice("codex")),
        claude: readProgram("claude", choice("claude")),
      },
      { concurrency: 2 },
    );
    const installed = install ? programs[install.name].reading : undefined;
    if (
      install &&
      (installed?.state !== "installed" ||
        (install.expected !== undefined && installed.version !== install.expected))
    )
      return;
    const changedPrograms = engines.filter(
      (name) => JSON.stringify(installations[name]) !== JSON.stringify(programs[name].reading),
    );
    const added: LaneRoute[] = [];
    for (const entry of wanted) {
      const saved = providerInstances[entry.instanceId];
      if (entry.firmKeyUnreadable && !saved) continue;
      const changed = yield* configure(
        entry,
        saved,
        saved ? undefined : firmKeys.get(entry.instanceId),
        programs[entry.lane.engine].binding.path,
      );
      if (
        (changed ||
          (changedPrograms.includes(entry.lane.engine) &&
            programs[entry.lane.engine].reading.state === "installed") ||
          entry.instanceId === refreshNew ||
          !prior.some(({ instanceId }) => instanceId === entry.instanceId)) &&
        !entry.missingKey &&
        saved?.enabled !== false
      )
        added.push(entry);
    }
    if (install && installed?.state === "installed") {
      const { path } = programs[install.name].binding;
      if ((yield* probeProgram(install.name, path, programEnv)) !== installed.version) return;
    }
    yield* Effect.try({
      try: () => {
        updateState(programBindings, (current) => {
          const next = { codex: programs.codex.binding, claude: programs.claude.binding };
          return JSON.stringify(current) === JSON.stringify(next) ? current : next;
        });
        for (const name of engines) {
          defaults[name] = programs[name].binding.path;
          installations[name] = programs[name].reading;
        }
      },
      catch: () => new InferencePolicyFailure({ operation: "write" }),
    });
    if (
      gatewayChanged ||
      changedPrograms.length ||
      added.length ||
      JSON.stringify(wanted) !== JSON.stringify(prior)
    )
      engine.replaceLanes(
        wanted,
        added.map(({ instanceId }) => instanceId),
      );
    return installed?.state === "installed" ? installed.version : undefined;
  });
  yield* withSettingsWrite(providerWrites, reconcileLanes());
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
  const refreshEngine = Effect.fn("InferencePolicy.refreshEngine")(function* (
    name: Lane["engine"],
  ) {
    const { providerInstances } = yield* readSettings();
    const routes = engine.providers.lanes();
    const siblings = routes.filter(
      ({ instanceId, lane }) =>
        lane.engine === name &&
        providerInstances[instanceId] &&
        providerInstances[instanceId].enabled !== false,
    );
    return yield* Effect.forEach(
      siblings,
      (entry) => refresh(entry).pipe(Effect.orElseSucceed(() => undefined)),
      {
        concurrency: "unbounded",
      },
    );
  });
  const finishInstall = (name: Lane["engine"], discover: boolean, expected?: string) =>
    withSettingsWrite(providerWrites, reconcileLanes(undefined, { name, discover, expected }));
  const claudeProviders = yield* withClaudeSetup(
    engine.providers,
    direct("claude").instanceId,
    claudeHome,
    path,
    () => authBinary("claude"),
    () => finishInstall("claude", true).pipe(Effect.map((version) => version !== undefined)),
  );
  const setBinaryPath = Effect.fn("InferencePolicy.setBinaryPath")(function* (
    name: Lane["engine"],
    input: string,
  ) {
    const path = input.trim();
    if (path && (!isAbsolute(path) || !validPath(path)))
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    yield* Effect.try({
      try: () =>
        updateState(programBindings, (current) => ({
          ...current,
          [name]: path ? { source: "chosen", path } : undefined,
        })),
      catch: () => new InferencePolicyFailure({ operation: "write" }),
    });
    yield* reconcileLanes(direct(name).instanceId);
  });
  const codexSetup = yield* withCodexSetup(
    claudeProviders,
    direct("codex").instanceId,
    managedCodex,
    (version, discover) => finishInstall("codex", discover, version),
  );
  const providers = codexSetup.providers(
    yield* withNativeCodexAuth(claudeProviders, direct("codex").instanceId, codexHome, path, () =>
      authBinary("codex"),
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
    if (read(personalLanes).kind === "unavailable")
      return yield* new InferencePolicyFailure({ operation: "read" });
    if (replacement && value) {
      yield* configure(replacement, undefined, value);
    }
    yield* Effect.try({
      try: () => updateState(personalLanes, (current) => ({ ...current, [kind]: revision })),
      catch: () => new InferencePolicyFailure({ operation: "write" }),
    });
    yield* reconcileLanes(replacement?.instanceId);
  });

  return {
    ...engine,
    reconcile: () =>
      refreshAccounts().pipe(Effect.andThen(withSettingsWrite(providerWrites, reconcileLanes()))),
    providers: {
      ...providers,
      browserForcedOnByMachine,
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
            yield* withSettingsWrite(
              providerWrites,
              reconcileLanes(entry?.firmKeyUnreadable ? entry.instanceId : undefined),
            );
            return yield* refreshEngine(name);
          });
        if (
          act.kind === "install" &&
          !(name === "claude" ? providers.nativeClaude : providers.codexSetup)
        )
          return providers.act(act, driver).pipe(
            Effect.tap(() =>
              providers.installation(act.instanceId).pipe(
                Effect.repeat({
                  schedule: Schedule.spaced("1 second"),
                  until: (state) =>
                    state?.phase === "succeeded" ||
                    state?.phase === "failed" ||
                    state?.phase === "cancelled",
                }),
                Effect.andThen(refreshEngine(name)),
                Effect.timeout("8 minutes"),
                Effect.ignore,
                Effect.forkIn(scope),
              ),
            ),
          );
        if (
          (act.kind === "update-runtime" && !(name === "codex" && providers.codexSetup)) ||
          act.kind === "remove-installation"
        )
          return providers.act(act, driver).pipe(Effect.tap(() => refreshEngine(name)));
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
                (error) => committed || error instanceof SettingsWriteTimeout,
                () => new GatewaySaveDeadline({ committed }),
              ),
              Effect.catchDefect((cause) =>
                committed ? new GatewaySaveDeadline({ committed: true }) : Effect.die(cause),
              ),
            );
          }),
        setKey,
        binaryPath: (name) =>
          Effect.sync(() => {
            const saved = read(programBindings);
            if (saved.kind === "unavailable") return undefined;
            const binding = saved.kind === "ok" ? saved.value[name] : undefined;
            return binding?.source === "chosen" ? binding.path : null;
          }),
        setBinaryPath,
      },
    } satisfies ProviderRuntime,
  };
});
