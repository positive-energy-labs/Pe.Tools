import { LaneChoice, LaneIdentity, type Lane, type LaneId } from "@pe/agent-contracts/pea-session";
import { randomBytes, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Clock, Effect, FileSystem, Option, Schedule, Schema, Semaphore } from "effect";
import { z } from "zod";
import { sharedKeysAsync } from "@pe/host-contracts/shared-keys";
import { read, stateKind, updateState } from "@pe/host-contracts/kinds";
import { firmHome } from "@pe/host-contracts/product-paths";
import {
  personalLanesKind,
  inferencePolicy,
  InferencePolicyFailure,
  programBindingsKind,
  type programBinding,
  type InstallCandidate,
  verifyInstall,
} from "./inference-policy.ts";
import { T3_CONTEXT_SECRET_VARIABLE } from "@pe/runtime/context";
import { hostOwnership, hostState } from "../host-ownership.ts";
import { RunRegistry } from "../run-registry.ts";
import { ChatBrowser } from "../chat-browser.ts";
import { checkEngineBrowserPolicy } from "./browser-policy.ts";
import { registerT3ProviderHomes } from "../t3-provider-homes.ts";
import { openEngine } from "./engine.ts";
import { laneRoute, subscriptionSource, type EngineInstallation, type LaneRoute } from "./lanes.ts";
import { attachRunBinding } from "./run-binding.ts";
import { withClaudeSetup } from "./claude-setup.ts";
import { makeManagedCodex, withCodexSetup } from "./codex-setup.ts";
import { AgentSettingsRefusal } from "./agent-settings.ts";
import { type GatewayModelReader, type GatewayReading } from "./gateway-models.ts";
import { withNativeCodexAuth, type ProviderRuntime } from "./provider-wire.ts";
import { engineDiscovery, mergePath, resolveEngineProgram, validPath } from "./engine-path.ts";
import { sidecarEngineHomes, sidecarEnvironment } from "./sidecar.ts";
import { GatewaySaveDeadline, SettingsWriteTimeout, withSettingsWrite } from "./settings-write.ts";
import { publishDiagnosticHomes } from "./diagnostics-homes.ts";
import { makeProgramProbe } from "./program-probe.ts";
import { planProviderSetups } from "./provider-roster.ts";
import {
  binaryPathOf,
  loadProviderIdentities,
  driverFor,
  makeSetupWriter,
  providerSettings,
} from "./provider-setup.ts";

export const defaultLaneKind = stateKind({
  schema: z.custom<LaneChoice>(Schema.is(LaneChoice)),
  place: () => "Default for new chats",
  segments: () => ["agent-default-lane.json"],
});

const identityKind = stateKind<LaneIdentity, [string]>({
  schema: z.custom<LaneIdentity>(Schema.is(LaneIdentity)),
  place: () => "Chat engine history",
  segments: (id: string) => ["t3", "provider-identities", id],
});
const engines = ["codex", "claude"] as const;
const managedInstance = (id: string) => /^pea-[a-f0-9]{60}$/.test(id);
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
  const managedRoot = join(machine.state, "provider-tools", "codex");
  const exchangeSecret = randomBytes(32).toString("base64url");
  // Keep retired credentials in the filter while their old engine processes may still report.
  const diagnosticSecrets = new Set([exchangeSecret]);
  yield* Effect.forEach([identityRoot, managedRoot], (path) =>
    fs.makeDirectory(path, { recursive: true }),
  );
  const removeRetired = (path: string) => {
    const within = relative(machine.state, path);
    if (!within || within.startsWith("..") || isAbsolute(within))
      return Effect.die("Retired engine state must stay inside the machine state directory");
    return fs.remove(path, { recursive: true, force: true });
  };
  const identify = (id: string) => identityKind.in(machine, id);
  const descriptions = yield* loadProviderIdentities(identityRoot, identify);
  const knownFirmSetups = new Map(
    descriptions.filter(({ pays }) => pays === "firm-key").map((lane) => [lane.id, lane]),
  );
  const codexHome = join(machine.state, "t3-provider-homes", "codex");
  const claudeHome = join(machine.state, "t3-provider-homes", "claude");
  const probeProgram = yield* makeProgramProbe();
  const managedCodex = yield* makeManagedCodex(managedRoot, removeRetired, probeProgram);
  const path = mergePath(dirname(managedCodex.binary), yield* engineDiscovery(machine.state));
  const sidecarEnv = { PATH: path, [T3_CONTEXT_SECRET_VARIABLE]: exchangeSecret };
  const programEnv = sidecarEnvironment(baseDir, sidecarEnv);
  const unresolved = (name: Lane["engine"]) => join(baseDir, "unresolved-programs", name + ".exe");
  const programBindings = programBindingsKind.in(machine);
  const defaults = { codex: unresolved("codex"), claude: unresolved("claude") };
  const installations: Record<Lane["engine"], EngineInstallation> = {
    codex: { state: "checking" },
    claude: { state: "checking" },
  };
  const readProgram = Effect.fn("InferencePolicy.readProgram")(function* (
    name: Lane["engine"],
    choice: z.infer<typeof programBinding> | undefined,
    searchPath: string,
    staged?: string,
    recover = true,
  ) {
    const env = { ...programEnv, PATH: searchPath };
    const probe = (candidate: string) => probeProgram(name, candidate, env);
    const discovered = choice?.source !== "chosen";
    let path = choice?.path ?? unresolved(name);
    let version: string | undefined;
    if (!discovered) {
      version = yield* probe(
        staged && path === managedCodex.binary ? join(staged, "bin", "codex.exe") : path,
      );
    } else {
      path = unresolved(name);
      if (name === "codex") {
        const active = staged || !recover || (yield* managedCodex.ensureActive(true));
        if (active) {
          path = managedCodex.binary;
          version = yield* probe(staged ? join(staged, "bin", "codex.exe") : path);
        }
      }
      if (!version) {
        const match = yield* resolveEngineProgram(name, env, probe);
        if (match) ({ path, version } = match);
      }
    }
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
  const refresh = (entry: LaneRoute) => engine.refreshProvider(entry.instanceId);
  const authBinary = (name: Lane["engine"]) =>
    readSettings().pipe(
      Effect.map(({ providerInstances }) =>
        binaryPathOf(providerInstances[direct(name).instanceId]?.config),
      ),
    );
  const { configure, disableUnmanaged, removeInstance } = yield* makeSetupWriter({
    identify,
    engine,
    knownFirmSetups,
    diagnosticSecrets,
    codexHome,
    claudeHome,
    homes,
    gatewayReading,
    sqliteRoot,
    prepareSqlite: (path) => fs.makeDirectory(path, { recursive: true }),
  });

  const pendingRetirements = new Set<string>();
  const reconcileLanes = Effect.fn("InferencePolicy.reconcile")(function* (
    refreshNew?: LaneId,
    install?: InstallCandidate,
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
    const readings = yield* Effect.forEach(gateways, readGatewayModels, { concurrency: 2 });
    const prior = engine.providers.lanes();
    const privateHomes = (yield* fs.exists(sqliteRoot)) ? yield* fs.readDirectory(sqliteRoot) : [];
    const sharedKeys = yield* Effect.promise((signal) =>
      sharedKeysAsync(machine, firmRoot, signal),
    );
    const { wanted, firmKeys, gatewayChanged } = planProviderSetups({
      override,
      firm,
      firmRoot,
      readings,
      gatewayCatalogs,
      prior,
      privateHomes,
      sharedKeys,
      personal,
      providerInstances,
      knownFirmSetups,
      diagnosticSecrets,
      codexHome,
      claudeHome,
    });
    const savedPrograms = read(programBindings);
    if (savedPrograms.kind === "unavailable") return;
    const priorPrograms = savedPrograms.kind === "ok" ? savedPrograms.value : {};
    const choice = (name: Lane["engine"]) =>
      install?.discover && install.name === name ? undefined : priorPrograms[name];
    const searchPath = yield* engineDiscovery(machine.state);
    const programs = yield* Effect.all(
      {
        codex: readProgram("codex", choice("codex"), searchPath, install?.staged, !install),
        claude: readProgram("claude", choice("claude"), searchPath),
      },
      { concurrency: 2 },
    );
    const installed = install ? programs[install.name].reading : undefined;
    if (install) {
      yield* verifyInstall(
        install,
        programs[install.name],
        managedCodex.binary,
        searchPath,
        programEnv,
        probeProgram,
      );
      if (install.staged) yield* managedCodex.activate(install.staged, true);
    }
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
      if (dirname(privateHome) === sqliteRoot) yield* removeRetired(privateHome);
      pendingRetirements.delete(id);
      yield* (
        engine.providers.diagnostics?.event("setup-lifecycle", {
          act: "drained",
          setupId: id,
          outcome: "removed",
        }) ?? Effect.void
      );
    }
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
  const finishInstall = (
    name: Lane["engine"],
    discover: boolean,
    expected?: string,
    staged?: string,
  ) =>
    withSettingsWrite(
      providerWrites,
      reconcileLanes(undefined, { name, discover, expected, staged }),
    );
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
    (version, discover, staged) => finishInstall("codex", discover, version, staged),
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
      yield* configure(replacement, undefined, value, defaults[kind]);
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
