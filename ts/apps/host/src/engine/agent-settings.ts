import {
  agentSettingsSpecSchema,
  agentSettingsInstanceId,
  type AgentSettingsAct,
  type AgentSettingsField,
  type AgentSettingsSnapshot,
  type AgentSettingsValue,
  type ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import { Cache, Context, Effect, Option, Schema, Semaphore } from "effect";
import generated from "./agent-settings.generated.json" with { type: "json" };
import { builtInClaude } from "./engine.ts";
import type { ProviderRuntime } from "./provider-wire.ts";

const instance = Schema.StructWithRest(
  Schema.Struct({
    driver: Schema.String,
    displayName: Schema.optionalKey(Schema.String),
    config: Schema.optionalKey(Schema.Json),
    enabled: Schema.optionalKey(Schema.Boolean),
    environment: Schema.optionalKey(
      Schema.Array(
        Schema.StructWithRest(
          Schema.Struct({
            name: Schema.String,
            value: Schema.optionalKey(Schema.String),
            sensitive: Schema.optionalKey(Schema.Boolean),
            valueRedacted: Schema.optionalKey(Schema.Boolean),
          }),
          [Schema.JsonObject],
        ),
      ),
    ),
  }),
  [Schema.JsonObject],
);
const serverSettings = Schema.StructWithRest(
  Schema.Struct({ providerInstances: Schema.Record(agentSettingsInstanceId, instance) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
type Instance = typeof instance.Type;

type ProviderInstanceMutation =
  | { operation: "create" | "upsert"; instanceId: string; instance: Instance }
  | { operation: "remove"; instanceId: string };

/** The S1 wire adapter supplies both responses in T3's redacted client encoding. */
export interface T3SettingsClient<E = unknown> {
  getSettings(): Effect.Effect<unknown, E>;
  updateSettings(input: {
    patch: Record<string, AgentSettingsValue>;
    providerInstanceMutation?: ProviderInstanceMutation;
  }): Effect.Effect<unknown, E>;
}

export class AgentSettingsRefusal extends Schema.TaggedError<AgentSettingsRefusal>()(
  "AgentSettingsRefusal",
  {
    problem: Schema.Literals([
      "invalid-act",
      "invalid-field",
      "unknown-driver",
      "missing-instance",
      "busy",
    ]),
    cause: Schema.optionalKey(Schema.Unknown),
  },
) {}

class AgentSettingsUnavailable extends Schema.TaggedError<AgentSettingsUnavailable>()(
  "AgentSettingsUnavailable",
  { operation: Schema.Literals(["read", "update"]), cause: Schema.Unknown },
) {}

const objectValue = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;

function admits(field: AgentSettingsField, value: AgentSettingsValue) {
  if (value === null && field.nullable) return true;
  if (field.type === "number")
    return (
      typeof value === "number" &&
      value >= (field.minimum ?? -Infinity) &&
      value <= (field.maximum ?? Infinity)
    );
  if (field.type === "choice") return field.choices.some((choice) => choice.value === value);
  if (field.type === "json") return true;
  return typeof value === field.type;
}

const decodeValue = Schema.decodeUnknownOption(Schema.Json);
function projectValues(fields: readonly AgentSettingsField[], values: unknown) {
  return Object.fromEntries(
    fields.flatMap((field) => {
      if (field.hidden) return [];
      const value = field.path.reduce(objectValue, values);
      const key = field.path.join(".");
      if (field.secret) return [[key, value !== undefined && value !== null && value !== ""]];
      const parsed = decodeValue(value);
      return Option.isSome(parsed) && admits(field, parsed.value) ? [[key, parsed.value]] : [];
    }),
  );
}

function checkedField(
  fields: readonly AgentSettingsField[],
  act: Extract<AgentSettingsAct, { kind: "field" }>,
) {
  const field = fields.find(
    (field) =>
      !field.hidden &&
      field.path.length === act.path.length &&
      field.path.every((key, index) => key === act.path[index]),
  );
  return field && admits(field, act.value)
    ? Effect.succeed(field)
    : new AgentSettingsRefusal({ problem: "invalid-field" });
}

const lockedRuntimeFields = (id: string) =>
  id === "codex"
    ? ["homePath", "shadowHomePath", "setupMode", "binaryPath", "launchArgs"]
    : id === "pea-claude"
      ? ["homePath", "launchArgs"]
      : [];

const gatewayField: AgentSettingsField = {
  path: ["inferenceGateway"],
  type: "string",
  title: "Inference gateway URL",
  description:
    "Applies to Codex and Pea Claude. Leave blank to inherit the firm default, or enter direct to bypass it.",
  choices: [],
  default: "",
  secret: false,
  driver: null,
  hidden: false,
  placeholder: "https://aperture.example.ts.net",
};

const gatewayModelList = Schema.Struct({ data: Schema.Array(Schema.Unknown) });
const decodeGatewayModel = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.NonEmptyString,
    provider: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          id: Schema.optionalKey(Schema.String),
          requires_client_auth: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    ),
  }),
);

class GatewayModelsUnavailable extends Schema.TaggedError<GatewayModelsUnavailable>()(
  "GatewayModelsUnavailable",
  {},
) {}

const gatewayModelListLimit = 1_000_000;

const readGatewayModels = Effect.fn("AgentSettingsDoor.readGatewayModels")(
  function* (gateway: string) {
    const payload = yield* Effect.tryPromise({
      try: async (signal): Promise<unknown> => {
        const response = await fetch(`${gateway}/v1/models`, {
          method: "GET",
          credentials: "omit",
          // A followed redirect could leave the gateway. "error" rejects before the body can be
          // cancelled and leaves the connection open, so take the 3xx and cancel it below.
          redirect: "manual",
          signal,
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new GatewayModelsUnavailable();
        }
        // A model list is kilobytes. Leaving the loop early cancels the stream.
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > gatewayModelListLimit) throw new GatewayModelsUnavailable();
          chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      },
      catch: () => new GatewayModelsUnavailable(),
    });
    const { data } = yield* Schema.decodeUnknownEffect(gatewayModelList)(payload);
    return {
      gateway,
      models: data.flatMap((value) => {
        const row = decodeGatewayModel(value);
        if (Option.isNone(row)) return [];
        const { id, provider } = row.value;
        return [
          {
            id,
            ...(provider?.id !== undefined ? { providerId: provider.id } : {}),
            ...(provider?.requires_client_auth !== undefined
              ? { requiresClientAuth: provider.requires_client_auth }
              : {}),
          },
        ];
      }),
    } satisfies NonNullable<AgentSettingsSnapshot["gatewayModels"]>;
  },
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed(() => undefined),
);

export const makeAgentSettingsDoor = Effect.fn("AgentSettingsDoor.make")(function* (
  client: T3SettingsClient,
  runtime?: () => ProviderRuntime | undefined,
) {
  const spec = yield* Schema.decodeUnknownEffect(agentSettingsSpecSchema)(generated);
  // T3 replaces the whole instance. Extra provider writes are refused while one reads and saves.
  const providerWrites = yield* Semaphore.make(1);
  // Settings reads poll. The next read after expiry or a URL change does the lookup.
  // Room for a gateway change and back, so a pending lookup is not evicted and repeated.
  const gatewayModels = yield* Cache.make({
    capacity: 4,
    timeToLive: "1 minute",
    lookup: readGatewayModels,
  });
  const decodeSettings = Schema.decodeUnknownEffect(serverSettings);
  const settings = Effect.suspend(() => client.getSettings()).pipe(
    Effect.flatMap(decodeSettings),
    Effect.mapError((cause) => new AgentSettingsUnavailable({ operation: "read", cause })),
  );
  const project = (current: typeof serverSettings.Type): AgentSettingsSnapshot => ({
    spec,
    values: projectValues(spec.general, current),
    instances: Object.entries(current.providerInstances).flatMap(([id, instance]) => {
      const driver = spec.drivers.find((definition) => definition.driver === instance.driver);
      return driver
        ? [
            {
              id,
              driver: instance.driver,
              label: instance.displayName ?? id,
              values: projectValues(driver.fields, instance.config),
            },
          ]
        : [];
    }),
  });

  const read = Effect.fn("AgentSettingsDoor.read")(function* () {
    const current = yield* settings;
    const snapshot = project(current);
    const port = runtime?.();
    if (!port) return snapshot;
    const gateway = yield* (
      port.inference
        ?.gateway()
        .pipe(
          Effect.mapError((cause) => new AgentSettingsUnavailable({ operation: "read", cause })),
        ) ?? Effect.succeed(undefined)
    );
    const configuredGateway =
      gateway?.override === "direct" ? "" : gateway?.override || gateway?.firm;
    const [providers, gatewayReading] = yield* Effect.all(
      [
        port
          .list()
          .pipe(
            Effect.mapError((cause) => new AgentSettingsUnavailable({ operation: "read", cause })),
          ),
        configuredGateway ? Cache.get(gatewayModels, configuredGateway) : Effect.succeed(undefined),
      ],
      { concurrency: 2 },
    );
    const rows = new Map(providers.map((row) => [row.instanceId, row.driver]));
    for (const [id, instance] of Object.entries(current.providerInstances))
      rows.set(id, instance.driver);
    for (const specDriver of spec.drivers)
      if (![...rows.values()].includes(specDriver.driver))
        rows.set(specDriver.driver, specDriver.driver);

    const projected = yield* Effect.forEach(
      rows,
      ([id, driver]) =>
        Effect.gen(function* () {
          const actual = providers.find((row) => row.instanceId === id);
          const saved = Object.hasOwn(current.providerInstances, id)
            ? current.providerInstances[id]
            : undefined;
          const definition = spec.drivers.find((row) => row.driver === driver);
          const label = definition?.label ?? driver;
          const enabled = saved?.enabled ?? actual?.enabled ?? false;
          const nativeClaude = port.nativeClaude === id;
          const nativeCodex = port.nativeCodex === id;
          const codexSetup = id === "codex" ? port.codexSetup?.() : undefined;
          const route = port.inference?.applied(id);
          const canInstall = codexSetup
            ? codexSetup.source === undefined
            : (nativeClaude && !actual?.installed) || actual?.setup?.canInstall === true;
          const canSignIn =
            nativeClaude || nativeCodex
              ? actual?.installed === true
              : actual?.setup?.canAuthenticate === true;
          const [runtimeInstallation, signIn] = yield* Effect.all(
            [
              !codexSetup && (nativeClaude || canInstall)
                ? port.installation(id).pipe(Effect.orElseSucceed(() => undefined))
                : Effect.succeed(undefined),
              nativeClaude || canSignIn
                ? port.signIn(id).pipe(Effect.orElseSucceed(() => undefined))
                : Effect.succeed(undefined),
            ],
            { concurrency: 2 },
          );
          const installation = codexSetup ? codexSetup.installation : runtimeInstallation;
          const signedIn = actual?.auth.status === "authenticated";
          const accountSignedIn = route
            ? route.credential === "subscription"
            : nativeClaude
              ? signIn?.phase === "succeeded" ||
                (signedIn && actual.auth.type !== "apiKey" && actual.auth.type !== "bedrock")
              : signedIn;
          const status = !enabled
            ? "Disabled"
            : !actual
              ? "Checking status"
              : !actual.installed
                ? "Runtime unavailable"
                : signedIn
                  ? "Authenticated"
                  : actual.auth.status === "unauthenticated"
                    ? "Sign-in required"
                    : actual.status === "ready"
                      ? "Ready"
                      : "Check required";
          const mark =
            driver === "claudeAgent" ? "claude" : driver === "codex" ? "codex" : undefined;
          const version = actual?.installedVersion ?? actual?.version;
          const advisory = actual?.versionAdvisory;
          const update = actual?.updateState;
          return {
            id,
            driver,
            label,
            enabled,
            status,
            displayName: saved?.displayName ?? actual?.displayName ?? label,
            ...(mark ? { mark } : {}),
            lockedFields: lockedRuntimeFields(id),
            values: projectValues(definition?.fields ?? [], saved?.config),
            ...(actual ? { installed: actual.installed } : {}),
            ...(version ? { version } : {}),
            ...(actual?.message ? { detail: actual.message } : {}),
            ...(actual?.auth.label ? { account: actual.auth.label } : {}),
            signedIn: accountSignedIn,
            ...(route
              ? { inference: { ...route, pending: port.inference?.pending() ?? false } }
              : {}),
            ...(actual?.runtimePaths ? { home: actual.runtimePaths.homePath } : {}),
            canInstall,
            canSignIn,
            canSignOut:
              accountSignedIn &&
              (nativeClaude || nativeCodex || (actual?.auth.canLogout ?? canSignIn)),
            canUpdate: codexSetup?.source === "pe" || advisory?.canUpdate === true,
            ...(advisory && codexSetup?.source !== "pe"
              ? { latestVersion: advisory.latestVersion }
              : {}),
            ...(update && codexSetup?.source !== "pe"
              ? { updateStatus: update.status, updateDetail: update.message }
              : {}),
            ...(installation ? { installation } : {}),
            ...(signIn ? { signIn } : {}),
            environment: (saved?.environment ?? []).map(
              ({ name, value, sensitive, valueRedacted, secret }) =>
                sensitive || valueRedacted || secret
                  ? { name, secret: true }
                  : { name, secret: false, value: value ?? "" },
            ),
          } satisfies ProviderReading;
        }),
      { concurrency: 6 },
    );
    return {
      ...snapshot,
      ...(gateway
        ? {
            spec: {
              ...snapshot.spec,
              general: [
                { ...gatewayField, ...(gateway.firm ? { placeholder: gateway.firm } : {}) },
                ...snapshot.spec.general,
              ],
            },
            values: { ...snapshot.values, inferenceGateway: gateway.override },
          }
        : {}),
      providers: projected,
      ...(gatewayReading ? { gatewayModels: gatewayReading } : {}),
    } satisfies AgentSettingsSnapshot;
  });

  const update = Effect.fn("AgentSettingsDoor.update")(function* (
    input: Parameters<T3SettingsClient["updateSettings"]>[0],
  ) {
    return yield* client.updateSettings(input).pipe(
      Effect.flatMap(decodeSettings),
      Effect.map(project),
      Effect.mapError((cause) => new AgentSettingsUnavailable({ operation: "update", cause })),
    );
  });

  const mutate = Effect.fn("AgentSettingsDoor.mutate")(function* (act: AgentSettingsAct) {
    if (
      "instanceId" in act &&
      act.instanceId === builtInClaude &&
      (act.kind === "remove-instance" ||
        act.kind === "create-instance" ||
        (act.kind === "enable-provider" && act.enabled))
    )
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    if (act.kind === "create-instance") {
      if (!spec.drivers.some((driver) => driver.driver === act.driver))
        return yield* new AgentSettingsRefusal({ problem: "unknown-driver" });
      const homePath = runtime?.()?.codexHome;
      return yield* update({
        patch: {},
        providerInstanceMutation: {
          operation: "create",
          instanceId: act.instanceId,
          instance: {
            driver: act.driver,
            enabled: true,
            ...(act.driver === "codex"
              ? { config: { setupMode: "managed", ...(homePath ? { homePath } : {}) } }
              : {}),
          },
        },
      });
    }
    if (act.kind === "remove-instance") {
      return yield* update({
        patch: {},
        providerInstanceMutation: { operation: "remove", instanceId: act.instanceId },
      });
    }
    const { instanceId } = act;
    const { providerInstances } = yield* settings;
    const existing =
      instanceId !== undefined && Object.hasOwn(providerInstances, instanceId)
        ? providerInstances[instanceId]
        : undefined;
    const port = runtime?.();
    const defaultDriver = port && spec.drivers.find((driver) => driver.driver === instanceId);
    const actual =
      !existing && port && defaultDriver
        ? (yield* port
            .list()
            .pipe(
              Effect.mapError(
                (cause) => new AgentSettingsUnavailable({ operation: "read", cause }),
              ),
            )).find((provider) => provider.instanceId === instanceId)
        : undefined;
    const current =
      existing ??
      (defaultDriver
        ? { driver: defaultDriver.driver, enabled: actual?.enabled ?? false }
        : undefined);
    if (instanceId === undefined || current === undefined)
      return yield* new AgentSettingsRefusal({ problem: "missing-instance" });
    const save = (instance: Instance) =>
      update({
        patch: {},
        providerInstanceMutation: { operation: "upsert", instanceId, instance },
      });
    if (act.kind === "enable-provider") return yield* save({ ...current, enabled: act.enabled });
    if (act.kind === "name-provider") {
      const { displayName: _previous, ...rest } = current;
      return yield* save(act.name.trim() ? { ...rest, displayName: act.name.trim() } : rest);
    }
    if (act.kind === "set-environment" || act.kind === "remove-environment") {
      const peRoute = port?.inference?.applied(instanceId);
      const keyName = current.driver === "codex" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
      const managedKey = peRoute && act.name.toUpperCase() === keyName;
      const reserved =
        peRoute &&
        /^(?:OPENAI_BASE_URL|ANTHROPIC_BASE_URL|CODEX_HOME|CLAUDE_CONFIG_DIR|ANTHROPIC_AUTH_TOKEN)$/i.test(
          act.name,
        );
      if (reserved && act.kind === "set-environment")
        return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
      const name = managedKey ? keyName : act.name;
      const environment = (current.environment ?? []).filter((entry) =>
        managedKey ? entry.name.toUpperCase() !== name : entry.name !== name,
      );
      return yield* save({
        ...current,
        environment:
          act.kind === "set-environment"
            ? [
                ...environment,
                { name, value: act.value, sensitive: managedKey ? true : act.secret },
              ]
            : environment,
      });
    }
    if (act.kind !== "field") {
      if (!port) return yield* new AgentSettingsRefusal({ problem: "missing-instance" });
      yield* port
        .act(act, current.driver)
        .pipe(
          Effect.mapError((cause) => new AgentSettingsUnavailable({ operation: "update", cause })),
        );
      return project(yield* settings);
    }
    const driver = spec.drivers.find((driver) => driver.driver === current.driver);
    const field = yield* checkedField(driver?.fields ?? [], act);
    const [key] = field.path;
    if (runtime?.() && lockedRuntimeFields(instanceId).includes(key))
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    const siblings = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
      current.config ?? {},
    ).pipe(
      Effect.mapError((cause) => new AgentSettingsUnavailable({ operation: "update", cause })),
    );
    const config = { ...siblings, [key]: act.value };
    if (!field.secret && field.omitWhenEmpty && act.value === "") delete config[key];
    return yield* save({ ...current, config });
  });

  return {
    read,
    act: Effect.fn("AgentSettingsDoor.act")(function* (act: AgentSettingsAct) {
      if (act.kind === "field" && act.instanceId === undefined) {
        const inference = runtime?.()?.inference;
        if (inference && act.path.length === 1 && act.path[0] === gatewayField.path[0]) {
          yield* checkedField([gatewayField], act);
          if (typeof act.value !== "string")
            return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
          yield* inference
            .setGateway(act.value)
            .pipe(
              Effect.mapError((cause) =>
                cause instanceof AgentSettingsRefusal
                  ? cause
                  : new AgentSettingsUnavailable({ operation: "update", cause }),
              ),
            );
          return yield* read();
        }
        const { path } = yield* checkedField(spec.general, act);
        const patch = path.reduceRight<Record<string, AgentSettingsValue>>(
          (rest, key, index) => ({ [key]: index === path.length - 1 ? act.value : rest }),
          {},
        );
        const response = yield* update({ patch });
        return runtime?.() ? yield* read() : response;
      }
      const writes = runtime?.()?.providerWrites ?? providerWrites;
      const result = yield* writes.withPermitsIfAvailable(1)(mutate(act));
      if (Option.isNone(result)) return yield* new AgentSettingsRefusal({ problem: "busy" });
      return runtime?.() ? yield* read() : result.value;
    }),
  };
});

/** S1 supplies this service only for a host composed with the T3 sidecar. */
export class AgentSettingsDoor extends Context.Service<
  AgentSettingsDoor,
  Effect.Success<ReturnType<typeof makeAgentSettingsDoor>>
>()("pe/AgentSettingsDoor") {}
