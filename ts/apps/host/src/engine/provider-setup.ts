import { LaneIdentity, type LaneId } from "@pe/agent-contracts/pea-session";
import { join } from "node:path";
import { Effect, FileSystem, Option, Schema } from "effect";
import { readState, stateValue, updateState, type StoredFile } from "@pe/host-contracts/kinds";
import { codexLaneArgs, laneKeyName, type registerT3ProviderHomes } from "../t3-provider-homes.ts";
import { gatewayReference } from "./diagnostic.ts";
import type { openEngine } from "./engine.ts";
import { gatewayModelConfig, type GatewayReading } from "./gateway-models.ts";
import type { LaneRoute } from "./lanes.ts";
import { T3SettingsFailure } from "./rpc.ts";

export type SetupInstance = Schema.JsonObject & { driver: string };

export const providerSettings = Schema.Struct({
  providerInstances: Schema.Record(Schema.String, Schema.JsonObject),
  projectSettingsOverrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
});

const decodeObject = Schema.decodeUnknownOption(Schema.JsonObject);
const asObject = (value: unknown) => Option.getOrUndefined(decodeObject(value)) ?? {};
export function binaryPathOf(config: unknown) {
  const path = asObject(config).binaryPath;
  return typeof path === "string" ? path : undefined;
}
export const loadProviderIdentities = Effect.fn("InferencePolicy.loadProviderIdentities")(
  function* (root: string, identify: (id: string) => StoredFile<LaneIdentity, "state">) {
    const fs = yield* FileSystem.FileSystem;
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(LaneIdentity));
    return (yield* fs.readDirectory(root))
      .filter((id) => /^pea-[a-f0-9]{60}$/.test(id))
      .flatMap((id) => {
        const record = stateValue(
          readState(identify(id).path, (bytes) => {
            const identity = decode(bytes.toString("utf8"));
            if (identity.id !== id) throw Error("Engine setup identity does not match its address");
            return identity;
          }),
        );
        return record ? [record] : [];
      });
  },
);

export const driverFor = { codex: "codex", claude: "claudeAgent" } as const;

export const makeSetupWriter = Effect.fn("InferencePolicy.makeSetupWriter")(function* ({
  identify,
  engine,
  knownFirmSetups,
  diagnosticSecrets,
  codexHome,
  claudeHome,
  homes,
  gatewayReading,
  sqliteRoot,
  prepareSqlite,
}: {
  identify: (id: string) => StoredFile<LaneIdentity, "state">;
  engine: Effect.Success<ReturnType<typeof openEngine>>;
  knownFirmSetups: Map<LaneId, LaneIdentity>;
  diagnosticSecrets: Set<string>;
  codexHome: string;
  claudeHome: string;
  homes: Effect.Success<ReturnType<typeof registerT3ProviderHomes>>;
  gatewayReading: (address: string) => GatewayReading | undefined;
  sqliteRoot: string;
  prepareSqlite: (path: string) => Effect.Effect<void, unknown>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const writeInstance = (instanceId: string, instance: SetupInstance) =>
    engine.settings.updateSettings({
      patch: {},
      providerInstanceMutation: { operation: "upsert", instanceId, instance },
    });
  const removeInstance = (instanceId: string) =>
    engine.settings.updateSettings({
      patch: {},
      providerInstanceMutation: { operation: "remove", instanceId },
    });
  const configure = Effect.fn("InferencePolicy.configure")(function* (
    entry: LaneRoute,
    saved: Schema.JsonObject | undefined,
    key: string | undefined,
    binaryPath: string,
    save: (
      instanceId: string,
      instance: SetupInstance,
    ) => Effect.Effect<unknown, unknown> = writeInstance,
  ) {
    const { lane, route, instanceId } = entry;
    const identity = identify(instanceId);
    if (!(yield* fs.exists(identity.path)))
      yield* Effect.try({
        try: () => updateState(identity, () => lane),
        catch: (cause) => cause,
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
    if (isCodex) yield* prepareSqlite(sqliteHome);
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
    yield* save(instanceId, {
      // T3 owns the record; Pe patches only its own fields, so ones it does not know (accent color) survive.
      ...saved,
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

  const commitInstances = Effect.fn("InferencePolicy.commitInstances")(function* (
    instances: ReadonlyMap<string, SetupInstance>,
  ) {
    if (!instances.size) return;
    const decode = Schema.decodeUnknownEffect(providerSettings);
    const read = () => engine.settings.getSettings().pipe(Effect.flatMap(decode));
    const { providerInstances } = yield* read();
    // The pinned server replaces this map in one atomic write. Keep every other instance
    // and its redacted secret references from the latest read.
    const matches = (saved: typeof providerInstances) =>
      [...instances].every(
        ([id, instance]) => binaryPathOf(saved[id]?.config) === binaryPathOf(instance.config),
      );
    yield* engine.settings
      .updateSettings({
        patch: { providerInstances: { ...providerInstances, ...Object.fromEntries(instances) } },
      })
      .pipe(
        Effect.flatMap(decode),
        Effect.catch((error) =>
          read().pipe(
            Effect.flatMap((result) =>
              matches(result.providerInstances) ? Effect.succeed(result) : Effect.fail(error),
            ),
          ),
        ),
        Effect.flatMap(({ providerInstances }) =>
          matches(providerInstances) ? Effect.void : new T3SettingsFailure({ operation: "update" }),
        ),
      );
  });
  return { configure, commitInstances, disableUnmanaged, removeInstance };
});
