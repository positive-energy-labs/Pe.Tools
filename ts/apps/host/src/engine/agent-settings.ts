import {
  agentSettingsSpecSchema,
  agentSettingsInstanceId,
  type AgentSettingsAct,
  type AgentSettingsField,
  type AgentSettingsSnapshot,
  type AgentSettingsValue,
} from "@pe/agent-contracts/agent-settings";
import { Context, Effect, Option, Schema, Semaphore } from "effect";
import generated from "./agent-settings.generated.json" with { type: "json" };

const instance = Schema.StructWithRest(
  Schema.Struct({
    driver: Schema.String,
    displayName: Schema.optionalKey(Schema.String),
    config: Schema.optionalKey(Schema.Json),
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

export const makeAgentSettingsDoor = Effect.fn("AgentSettingsDoor.make")(function* (
  client: T3SettingsClient,
) {
  const spec = yield* Schema.decodeUnknownEffect(agentSettingsSpecSchema)(generated);
  // T3 replaces the whole instance. Extra provider writes are refused while one reads and saves.
  const providerWrites = yield* Semaphore.make(1);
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
    if (act.kind === "create-instance") {
      if (!spec.drivers.some((driver) => driver.driver === act.driver))
        return yield* new AgentSettingsRefusal({ problem: "unknown-driver" });
      return yield* update({
        patch: {},
        providerInstanceMutation: {
          operation: "create",
          instanceId: act.instanceId,
          instance: { driver: act.driver, enabled: true },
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
    const current =
      instanceId !== undefined && Object.hasOwn(providerInstances, instanceId)
        ? providerInstances[instanceId]
        : undefined;
    if (instanceId === undefined || current === undefined)
      return yield* new AgentSettingsRefusal({ problem: "missing-instance" });
    const driver = spec.drivers.find((driver) => driver.driver === current.driver);
    const field = yield* checkedField(driver?.fields ?? [], act);
    const [key] = field.path;
    const siblings = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
      current.config ?? {},
    ).pipe(
      Effect.mapError((cause) => new AgentSettingsUnavailable({ operation: "update", cause })),
    );
    const config = { ...siblings, [key]: act.value };
    if (!field.secret && field.omitWhenEmpty && act.value === "") delete config[key];
    return yield* update({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId,
        instance: { ...current, config },
      },
    });
  });

  return {
    read: () => Effect.map(settings, project),
    act: Effect.fn("AgentSettingsDoor.act")(function* (act: AgentSettingsAct) {
      if (act.kind === "field" && act.instanceId === undefined) {
        const { path } = yield* checkedField(spec.general, act);
        const patch = path.reduceRight<Record<string, AgentSettingsValue>>(
          (rest, key, index) => ({ [key]: index === path.length - 1 ? act.value : rest }),
          {},
        );
        return yield* update({ patch });
      }
      const result = yield* providerWrites.withPermitsIfAvailable(1)(mutate(act));
      if (Option.isNone(result)) return yield* new AgentSettingsRefusal({ problem: "busy" });
      return result.value;
    }),
  };
});

/** S1 supplies this service only for a host composed with the T3 sidecar. */
export class AgentSettingsDoor extends Context.Service<
  AgentSettingsDoor,
  Effect.Success<ReturnType<typeof makeAgentSettingsDoor>>
>()("pe/AgentSettingsDoor") {}
