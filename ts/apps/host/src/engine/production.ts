import {
  readCredential,
  releaseCredential,
  reveal,
  type Secret,
} from "@pe/host-contracts/credential-read";
import type { LaneIdentity, Lane, LaneId } from "@pe/agent-contracts/pea-session";
import { randomBytes } from "node:crypto";
import { delimiter, dirname, join, resolve } from "node:path";
import { Effect, FileSystem, Option, Schema, Semaphore } from "effect";
import { minimumInferenceKeyLength, resolveKey } from "@pe/host-contracts/shared-keys";
import { read, updateState } from "@pe/host-contracts/kinds";
import { firmHome } from "@pe/host-contracts/product-paths";
import { T3_CONTEXT_SECRET_VARIABLE } from "@pe/runtime/context";
import { hostOwnership, hostState } from "../host-ownership.ts";
import { RunRegistry } from "../run-registry.ts";
import { ChatBrowser } from "../chat-browser.ts";
import { checkEngineBrowserPolicy } from "./browser-policy.ts";
import { laneKeyName, registerT3ProviderHomes } from "../t3-provider-homes.ts";
import { openEngine } from "./engine.ts";
import {
  blockedGatewayLane,
  isKeyedSetup,
  laneRoute,
  randomPersonalRevision,
  type LaneRoute,
} from "./lanes.ts";
import { attachRunBinding } from "./run-binding.ts";
import { nativeClaudeBin, withClaudeSetup } from "./claude-setup.ts";
import { resolveCodexBinary, withCodexSetup } from "./codex-setup.ts";
import { AgentSettingsRefusal } from "./agent-settings.ts";
import { type GatewayModelReader, type GatewayReading } from "./gateway-models.ts";
import { withNativeCodexAuth } from "./provider-wire.ts";
import {
  isCredentialName,
  registerDiagnosticSecrets,
} from "@pe/agent-contracts/diagnostic-redaction";
import { openKeyFingerprint } from "./inference-secrets.ts";
import { publishDiagnosticHomes } from "./diagnostics-homes.ts";
import { sidecarEngineHomes } from "./sidecar.ts";
import {
  disableUnmanaged,
  defaultLaneKind,
  fingerprintKind,
  identityKind,
  inferencePolicy,
  InferencePolicyFailure,
  instanceEnvironment,
  inferenceProviderConfig,
  inferenceProviderEnvironment,
  loadInferenceHistory,
  makeInferenceEvidence,
  managedInstance,
  personalLanesKind,
  providerSettings,
  usesSeed,
} from "./inference-evidence.ts";
export { defaultLaneKind } from "./inference-evidence.ts";

const engines = ["codex", "claude"] as const;
const driverFor = { codex: "codex", claude: "claudeAgent" } as const;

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
  const descriptions = yield* loadInferenceHistory(identityRoot);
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
  const { keyFingerprint, savedKey, savedSetupEvidence } = makeInferenceEvidence(
    machine,
    baseDir,
    fs,
    diagnosticSecrets,
    () => fingerprint,
  );
  const engine = yield* openEngine({
    browserPolicy: "disable-browser",
    browserSend: runs,
    baseDir,
    lanes: [],
    retiredLanes: descriptions,
    diagnosticSecrets: () => diagnosticSecrets,
    savedSetupEvidence,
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
    const { lane, instanceId } = entry;
    const identity = identityKind.in(machine, instanceId);
    if (!(yield* fs.exists(identity.path)))
      yield* Effect.try({
        try: () => updateState(identity, (current) => current ?? lane),
        catch: () => new InferencePolicyFailure({ operation: "write" }),
      });
    const isCodex = lane.engine === "codex";
    const config = inferenceProviderConfig(entry, saved?.config, {
      codexHome,
      binaryPath,
      claudeHome,
      claudeLaunchArgs: homes.claudeLaunchArgs,
    });
    if (saved && JSON.stringify(config) === JSON.stringify(saved.config) && key === undefined)
      return false;
    const sqliteHome = join(sqliteRoot, instanceId);
    if (isCodex) yield* fs.makeDirectory(sqliteHome, { recursive: true });
    const env = inferenceProviderEnvironment(entry, sqliteHome);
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
      engine.settings,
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
