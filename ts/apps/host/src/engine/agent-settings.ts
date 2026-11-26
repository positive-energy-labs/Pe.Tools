import {
  agentSettingsSpecSchema,
  type AgentSettingsAct,
  type AgentSettingsField,
  type AgentSettingsSnapshot,
  type AgentSettingsValue,
} from "@pe/agent-contracts/agent-settings";
import { Context } from "effect";
import { z } from "zod";
import generated from "./agent-settings.generated.json" with { type: "json" };

const spec = agentSettingsSpecSchema.parse(generated);
const jsonValue = z.json();
const configValues = z.record(z.string(), jsonValue);
const instance = z.looseObject({
  driver: z.string(),
  displayName: z.string().optional(),
  config: jsonValue.optional(),
});
const serverSettings = z.looseObject({ providerInstances: z.record(z.string(), instance) });
type Instance = z.infer<typeof instance>;

type ProviderInstanceMutation =
  | { operation: "create" | "upsert"; instanceId: string; instance: Instance }
  | { operation: "remove"; instanceId: string };

/** The S1 wire adapter supplies both responses in T3's redacted client encoding. */
export interface T3SettingsClient {
  getSettings(): Promise<unknown>;
  updateSettings(input: {
    patch: Record<string, AgentSettingsValue>;
    providerInstanceMutation?: ProviderInstanceMutation;
  }): Promise<unknown>;
}

export class AgentSettingsRefusal extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409,
  ) {
    super(message);
  }
}

const objectValue = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;

const readPath = (value: unknown, path: readonly string[]): unknown =>
  path.reduce(objectValue, value);

function admits(field: AgentSettingsField, value: AgentSettingsValue) {
  if (field.type === "choice") return field.choices.some((choice) => choice.value === value);
  if (field.type === "json") return true;
  return typeof value === field.type;
}

function projectValues(fields: readonly AgentSettingsField[], values: unknown) {
  return Object.fromEntries(
    fields.flatMap((field) => {
      if (field.hidden) return [];
      const value = readPath(values, field.path);
      const key = field.path.join(".");
      if (field.secret) return [[key, value !== undefined && value !== null && value !== ""]];
      const parsed = jsonValue.safeParse(value);
      return parsed.success && admits(field, parsed.data) ? [[key, parsed.data]] : [];
    }),
  );
}

function project(wire: unknown): AgentSettingsSnapshot {
  const settings = serverSettings.parse(wire);
  return {
    spec,
    values: projectValues(spec.general, settings),
    instances: Object.entries(settings.providerInstances).flatMap(([id, current]) => {
      const driver = spec.drivers.find((definition) => definition.driver === current.driver);
      return driver
        ? [
            {
              id,
              driver: current.driver,
              label: current.displayName ?? id,
              values: projectValues(driver.fields, current.config),
            },
          ]
        : [];
    }),
  };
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
  if (!field || !admits(field, act.value))
    throw new AgentSettingsRefusal("This setting does not accept that value.", 400);
  return field;
}

export function makeAgentSettingsDoor(client: T3SettingsClient) {
  // T3 replaces the whole instance. Refuse a second Pe provider write while the first reads and saves.
  let providerWritePending = false;
  return {
    read: async () => project(await client.getSettings()),
    act: async (act: AgentSettingsAct) => {
      if (act.kind === "field" && act.instanceId === undefined) {
        const { path } = checkedField(spec.general, act);
        const patch = path.reduceRight<Record<string, AgentSettingsValue>>(
          (rest, key, index) => ({ [key]: index === path.length - 1 ? act.value : rest }),
          {},
        );
        return project(await client.updateSettings({ patch }));
      }
      if (providerWritePending)
        throw new AgentSettingsRefusal("A provider change is still being saved.", 409);
      providerWritePending = true;
      try {
        let mutation: ProviderInstanceMutation;
        if (act.kind === "create-instance") {
          if (!spec.drivers.some((driver) => driver.driver === act.driver))
            throw new AgentSettingsRefusal("Unknown provider driver.", 400);
          mutation = {
            operation: "create",
            instanceId: act.instanceId,
            instance: { driver: act.driver, enabled: true },
          };
        } else if (act.kind === "remove-instance") {
          mutation = { operation: "remove", instanceId: act.instanceId };
        } else {
          const instanceId = act.instanceId!;
          const { providerInstances } = serverSettings.parse(await client.getSettings());
          const current = Object.hasOwn(providerInstances, instanceId)
            ? providerInstances[instanceId]
            : undefined;
          if (!current)
            throw new AgentSettingsRefusal("The provider instance is unavailable.", 409);
          const driver = spec.drivers.find((driver) => driver.driver === current.driver);
          const field = checkedField(driver?.fields ?? [], act);
          const key = field.path[0]!;
          const config = {
            ...configValues.parse(current.config ?? {}),
            [key]: act.value,
          };
          if (!field.secret && field.omitWhenEmpty && act.value === "") delete config[key];
          mutation = { operation: "upsert", instanceId, instance: { ...current, config } };
        }
        return project(
          await client.updateSettings({ patch: {}, providerInstanceMutation: mutation }),
        );
      } finally {
        providerWritePending = false;
      }
    },
  };
}

/** S1 supplies this service only for a host composed with the T3 sidecar. */
export class AgentSettingsDoor extends Context.Service<
  AgentSettingsDoor,
  ReturnType<typeof makeAgentSettingsDoor>
>()("pe/AgentSettingsDoor") {}
