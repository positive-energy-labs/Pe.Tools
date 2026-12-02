import { LaneChoice, LaneIdentity, type Lane, type LaneId } from "@pe/agent-contracts/pea-session";
import { randomBytes } from "node:crypto";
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
} from "./inference-policy.ts";
import { T3_CONTEXT_SECRET_VARIABLE } from "@pe/runtime/context";
import { hostOwnership, hostState } from "../host-ownership.ts";
import { RunRegistry } from "../run-registry.ts";
import { ChatBrowser } from "../chat-browser.ts";
import { checkEngineBrowserPolicy } from "./browser-policy.ts";
import { laneKeyName, registerT3ProviderHomes } from "../t3-provider-homes.ts";
import { openEngine } from "./engine.ts";
import {
  isKeyedSetup,
  laneRoute,
  randomPersonalRevision,
  subscriptionSource,
  type LaneRoute,
} from "./lanes.ts";
import { attachRunBinding } from "./run-binding.ts";
import { withClaudeSetup } from "./claude-setup.ts";
import { makeManagedCodex, withCodexSetup } from "./codex-setup.ts";
import { AgentSettingsRefusal } from "./agent-settings.ts";
import { type GatewayModelReader, type GatewayReading } from "./gateway-models.ts";
import { withNativeCodexAuth, type ProviderRuntime } from "./provider-wire.ts";
import { engineDiscovery, mergePath, ProgramNotFound, validPath } from "./engine-path.ts";
import { sidecarEngineHomes, sidecarEnvironment } from "./sidecar.ts";
import { GatewaySaveDeadline, SettingsWriteTimeout, withSettingsWrite } from "./settings-write.ts";
import { publishDiagnosticHomes } from "./diagnostics-homes.ts";
import { enginePrograms, type InstallCandidate } from "./engine-programs.ts";
import { makeProgramProbe } from "./program-probe.ts";
import { planProviderSetups } from "./provider-roster.ts";
import {
  binaryPathOf,
  driverFor,
  makeSetupWriter,
  providerSettings,
  type SetupInstance,
} from "./provider-setup.ts";

import {
  readCredential,
  releaseCredential,
  reveal,
  type Secret,
} from "@pe/host-contracts/credential-read";
import { minimumInferenceKeyLength } from "@pe/host-contracts/shared-keys";
import {
  isCredentialName,
  registerDiagnosticSecrets,
} from "@pe/agent-contracts/diagnostic-redaction";
import { payerRecordSink } from "./payer-records.ts";
import { openKeyFingerprint } from "./inference-secrets.ts";
import {
  fingerprintKind,
  instanceEnvironment,
  loadInferenceHistory,
  makeInferenceEvidence,
  usesSeed,
} from "./inference-evidence.ts";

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
const managedInstance = (id: string) => isKeyedSetup(id) || /^pea-[a-f0-9]{60}$/.test(id);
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
  const exchangeSlot = `t3:exchange:${baseDir}`;
  const exchangeSecret = readCredential(exchangeSlot, () => randomBytes(32).toString("base64url"));
  const diagnosticSecrets = new Set<string>();
  const unregister = registerDiagnosticSecrets(() => diagnosticSecrets);
  const providerSlots = new Set<string>();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unregister();
      releaseCredential(exchangeSlot, exchangeSecret);
      for (const slot of providerSlots) releaseCredential(slot);
    }),
  );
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
  const descriptions = yield* loadInferenceHistory(identityRoot);
  for (const identity of descriptions)
    if (usesSeed(identity) && !isKeyedSetup(identity.id)) diagnosticSecrets.add(identity.id);
  const knownFirmSetups = new Map(
    descriptions.filter(({ pays }) => pays === "firm-key").map((lane) => [lane.id, lane]),
  );
  const codexHome = join(machine.state, "t3-provider-homes", "codex");
  const claudeHome = join(machine.state, "t3-provider-homes", "claude");
  const probeProgram = yield* makeProgramProbe();
  const managedCodex = yield* makeManagedCodex(managedRoot, removeRetired, probeProgram);
  const startupPath = yield* engineDiscovery(machine.state);
  const path = mergePath(dirname(managedCodex.binary), startupPath);
  const sidecarEnv = { PATH: path, [T3_CONTEXT_SECRET_VARIABLE]: reveal(exchangeSecret) };
  const programBindings = programBindingsKind.in(machine);
  const programs = yield* enginePrograms(
    machine.state,
    baseDir,
    programBindings,
    managedCodex,
    probeProgram,
    sidecarEnvironment(baseDir, sidecarEnv),
  );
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
  const readSeed = openKeyFingerprint(machine).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
  let fingerprint = yield* readSeed;
  const { keyFingerprint, savedKey, savedSetupEvidence } = makeInferenceEvidence(
    machine,
    baseDir,
    fs,
    diagnosticSecrets,
    () => fingerprint,
  );
  const engine = yield* openEngine({
    savedSetupEvidence,
    payerRecord: payerRecordSink(machine),
    browserPolicy: "disable-browser",
    browserSend: runs,
    baseDir,
    lanes: [],
    gatewayReading,
    programInstallation: (name) => programs.applied[name].reading,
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
  const refresh = (entry: LaneRoute) => engine.refreshProvider(entry.instanceId);
  const authBinary = (name: Lane["engine"]) =>
    readSettings().pipe(
      Effect.map(({ providerInstances }) =>
        binaryPathOf(providerInstances[direct(name).instanceId]?.config),
      ),
    );
  const { configure, commitInstances, disableUnmanaged, removeInstance } = yield* makeSetupWriter({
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
    scanned: Effect.Success<ReturnType<typeof programs.scan>> = [],
    install?: InstallCandidate,
  ) {
    if (!fingerprint || !(yield* fingerprint.isCurrent)) fingerprint = yield* readSeed;
    const savedPersonal = read(personalLanes);
    // Never retire a setup while the file that identifies its current key is unavailable.
    if (savedPersonal.kind === "unavailable") return;
    const personal = savedPersonal.kind === "ok" ? savedPersonal.value : {};
    const { root: firmRoot } = yield* Effect.sync(() => firmHome());
    const gateway = yield* Effect.result(policy.gateway(firmRoot));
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
      if (!slot.startsWith("provider:environment:") || currentSlots.has(slot)) continue;
      releaseCredential(slot);
      providerSlots.delete(slot);
    }
    for (const slot of currentSlots) providerSlots.add(slot);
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
      history: descriptions,
      privateHomes,
      sharedKeys,
      personal,
      providerInstances,
      knownFirmSetups,
      seed: fingerprint,
      codexHome,
      claudeHome,
    });
    for (const entry of wanted) {
      if (entry.lane.pays !== "personal-key" || entry.missingKey) continue;
      const kind = entry.lane.engine;
      const stored = yield* savedKey(entry.instanceId, laneKeyName[kind]).pipe(Effect.option);
      if (Option.isNone(stored)) entry.unavailable = "saved-key-unreadable";
      else {
        const slot = `provider:personal:${kind}`;
        providerSlots.add(slot);
        readCredential(slot, () => stored.value);
      }
    }
    const { next, accepted: changed } = yield* programs.accept(scanned, install);
    const installed =
      install && changed.includes(install.name) ? next[install.name].reading : undefined;
    if (install && installed?.state !== "installed")
      return yield* new ProgramNotFound({ searched: scanned[0]?.searched ?? install.name });
    if (scanned.some(({ name, choosing }) => choosing && !changed.includes(name)))
      return yield* new SettingsWriteTimeout({ stage: "waiting" });
    const commit = Effect.gen(function* () {
      if (install) yield* programs.activate(install, next[install.name]);
      const accepted = new Set<string>(wanted.map(({ instanceId }) => instanceId));
      if (!fingerprint)
        for (const id of Object.keys(providerInstances)) if (managedInstance(id)) accepted.add(id);
      const kept = prior.filter(({ instanceId }) => accepted.has(instanceId));
      if (kept.length !== prior.length) engine.replaceLanes(kept);

      const retiring = [...new Set([...Object.keys(providerInstances), ...privateHomes])].filter(
        (id) => fingerprint && managedInstance(id) && !accepted.has(id),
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
      const changedPrograms = changed.filter(
        (name) =>
          JSON.stringify(programs.applied[name].reading) !== JSON.stringify(next[name].reading),
      );
      const added: LaneRoute[] = [];
      const batch = new Map<string, SetupInstance>();
      for (const entry of wanted) {
        const saved = providerInstances[entry.instanceId];
        if (entry.unavailable || (entry.firmKeyUnreadable && !saved)) continue;
        const changed = yield* configure(
          entry,
          saved,
          saved ? undefined : firmKeys.get(entry.instanceId),
          next[entry.lane.engine].binding.path,
          install ? (id, instance) => Effect.sync(() => batch.set(id, instance)) : undefined,
        );
        if (
          (changed ||
            (changedPrograms.includes(entry.lane.engine) &&
              next[entry.lane.engine].reading.state === "installed") ||
            entry.instanceId === refreshNew ||
            !prior.some(({ instanceId }) => instanceId === entry.instanceId)) &&
          !entry.missingKey &&
          saved?.enabled !== false
        )
          added.push(entry);
      }
      if (install) yield* commitInstances(batch);
      yield* Effect.try({
        try: () => programs.publish(next, changed),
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
      if (install && installed?.state === "installed" && installed.version) {
        install.committed(installed.version);
        return installed.version;
      }
    });
    return yield* install ? Effect.uninterruptible(commit) : commit;
  });
  const reconcile = (refreshNew?: LaneId) =>
    programs
      .scan()
      .pipe(
        Effect.flatMap((scanned) =>
          withSettingsWrite(providerWrites, reconcileLanes(refreshNew, scanned)),
        ),
      );
  const initial = yield* programs.scan({ startupPath });
  yield* withSettingsWrite(providerWrites, reconcileLanes(undefined, initial));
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
  const finishInstall = (install: InstallCandidate) =>
    programs
      .scan({ install })
      .pipe(
        Effect.flatMap((scanned) =>
          withSettingsWrite(providerWrites, reconcileLanes(undefined, scanned, install)),
        ),
      );
  const startInstall = (name: Lane["engine"]) =>
    withSettingsWrite(
      providerWrites,
      Effect.suspend(() =>
        programs.isInstalling(name)
          ? new SettingsWriteTimeout({ stage: "waiting" })
          : Effect.sync(() => programs.setInstalling(name, true)),
      ),
    );
  const stopInstall = (name: Lane["engine"]) => programs.setInstalling(name, false);
  const claudeProviders = yield* withClaudeSetup(
    engine.providers,
    direct("claude").instanceId,
    claudeHome,
    path,
    () => authBinary("claude"),
    (committed) => finishInstall({ name: "claude", discover: true, committed }),
    () => startInstall("claude"),
    () => stopInstall("claude"),
  );
  const setBinaryPath = Effect.fn("InferencePolicy.setBinaryPath")(function* (
    name: Lane["engine"],
    input: string,
  ) {
    const path = input.trim();
    if (path && (!isAbsolute(path) || !validPath(path)))
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    if (programs.isInstalling(name)) return yield* new SettingsWriteTimeout({ stage: "waiting" });
    const scanned = yield* programs.scan({ choose: { name, path } });
    if (!scanned.length) return yield* new InferencePolicyFailure({ operation: "read" });
    yield* withSettingsWrite(
      providerWrites,
      reconcileLanes(direct(name).instanceId, scanned).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const applied = programs.applied[name].binding;
            const saved = path
              ? applied.source === "chosen" && applied.path === path
              : applied.source === "discovered";
            return saved ? Effect.void : new InferencePolicyFailure({ operation: "write" });
          }),
        ),
      ),
    );
  });
  const codexSetup = yield* withCodexSetup(
    claudeProviders,
    direct("codex").instanceId,
    managedCodex,
    (expected, discover, staged, committed) =>
      finishInstall({ name: "codex", discover, expected, staged, committed }),
    () => startInstall("codex"),
    () => stopInstall("codex"),
  );
  const providers = codexSetup.providers(
    yield* withNativeCodexAuth(claudeProviders, direct("codex").instanceId, codexHome, path, () =>
      authBinary("codex"),
    ),
  );
  const setKey = Effect.fn("InferencePolicy.setKey")(function* (lane: LaneRoute, value?: Secret) {
    if (lane.lane.pays !== "personal-key")
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    const kind = lane.lane.engine;
    if (value && reveal(value).length < minimumInferenceKeyLength)
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    const revision = value ? randomPersonalRevision() : undefined;
    const replacement = revision
      ? laneRoute(kind, { gateway: "", credential: "personal-key" }, revision)
      : undefined;
    if (read(personalLanes).kind === "unavailable")
      return yield* new InferencePolicyFailure({ operation: "read" });
    if (replacement && value) {
      yield* configure(replacement, undefined, value, programs.applied[kind].binding.path);
      const seed = fingerprint;
      if (seed)
        yield* Effect.try(() =>
          updateState(fingerprintKind.in(machine, kind), () => ({
            setupId: replacement.instanceId,
            seedId: seed.seedId,
            digest: seed.digest(value),
          })),
        ).pipe(Effect.ignore);
    }
    yield* Effect.try({
      try: () => updateState(personalLanes, (current) => ({ ...current, [kind]: revision })),
      catch: () => new InferencePolicyFailure({ operation: "write" }),
    });
    const slot = `provider:personal:${kind}`;
    providerSlots.add(slot);
    readCredential(slot, () => value && reveal(value));
    yield* reconcileLanes(replacement?.instanceId);
  });

  return {
    ...engine,
    reconcile: () => refreshAccounts().pipe(Effect.andThen(reconcile())),
    providers: {
      ...providers,
      browserForcedOnByMachine,
      lanes: engine.providers.lanes,
      subscriptionAccount: engine.providers.subscriptionAccount,
      checkAppliedPrograms: () =>
        programs.checkApplied().pipe(
          Effect.tap((changed) =>
            Effect.sync(() => {
              if (changed) engine.replaceLanes(engine.providers.lanes());
            }),
          ),
          Effect.asVoid,
        ),
      forgetSend: engine.providers.forgetSend,
      diagnostics: engine.providers.diagnostics,
      providerWrites: (act, entry) => {
        switch (act.kind) {
          case "enable-provider":
          case "name-provider":
          case "set-environment":
          case "remove-environment":
            return providerWrites;
          case "field":
            return act.path[0] === "binaryPath" ? engineActs[entry.lane.engine] : providerWrites;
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
            yield* reconcile(entry?.firmKeyUnreadable ? entry.instanceId : undefined);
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
        keyFingerprint,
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
