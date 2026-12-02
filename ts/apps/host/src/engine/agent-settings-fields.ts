import { Effect, Option, Schema } from "effect";
import type {
  AgentSettingsAct,
  AgentSettingsField,
  AgentSettingsValue,
} from "@pe/agent-contracts/agent-settings";
import type { GatewayDisplay } from "@pe/agent-contracts/gateway";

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
export const serverSettings = Schema.StructWithRest(
  Schema.Struct({ providerInstances: Schema.Record(Schema.String, instance) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
export type Instance = typeof instance.Type;

export class AgentSettingsRefusal extends Schema.TaggedError<AgentSettingsRefusal>()(
  "AgentSettingsRefusal",
  {
    problem: Schema.Literals(["invalid-act", "invalid-field", "missing-instance", "busy"]),
  },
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
export function projectValues(
  fields: readonly AgentSettingsField[],
  values: unknown,
  throughGateway = false,
) {
  return Object.fromEntries(
    fields.flatMap((field) => {
      if (field.hidden) return [];
      const value = field.path.reduce(objectValue, values);
      const key = field.path.join(".");
      if (key === "inferenceGateway") return [];
      // The engine's launch arguments contain its private gateway address in several options.
      if (throughGateway && key === "launchArgs") return [];
      if (field.secret) return [[key, value !== undefined && value !== null && value !== ""]];
      const parsed = decodeValue(value);
      return Option.isSome(parsed) && admits(field, parsed.value) ? [[key, parsed.value]] : [];
    }),
  );
}

export function checkedField(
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

export const gatewayField: AgentSettingsField = {
  path: ["inferenceGateway"],
  type: "string",
  title: "Inference gateway URL",
  description:
    "Adds gateway choices for new chats. Leave blank to use the firm gateway, or enter direct to prefer a direct connection.",
  choices: [],
  default: "",
  secret: false,
  driver: null,
  hidden: false,
  placeholder: "https://aperture.example.ts.net",
};
export const publicGatewayField = (firm?: GatewayDisplay): AgentSettingsField =>
  firm ? { ...gatewayField, placeholder: firm } : gatewayField;
