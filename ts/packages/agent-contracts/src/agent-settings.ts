import { Schema } from "effect";

const path = Schema.NonEmptyArray(Schema.NonEmptyString);
const scalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean]);
export const agentSettingsInstanceId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
);
const instanceId = agentSettingsInstanceId;
const field = Schema.Struct({
  path,
  type: Schema.Literals(["string", "number", "boolean", "choice", "json"]),
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  choices: Schema.Array(Schema.Struct({ value: scalar, label: Schema.String })),
  default: Schema.Json,
  secret: Schema.Boolean,
  driver: Schema.NullOr(Schema.String),
  hidden: Schema.Boolean,
  nullable: Schema.optionalKey(Schema.Boolean),
  minimum: Schema.optionalKey(Schema.Number),
  maximum: Schema.optionalKey(Schema.Number),
  placeholder: Schema.optionalKey(Schema.String),
  multiline: Schema.optionalKey(Schema.Boolean),
  visibleWhen: Schema.optionalKey(
    Schema.Struct({ field: Schema.String, values: Schema.Array(Schema.String) }),
  ),
  omitWhenEmpty: Schema.optionalKey(Schema.Boolean),
});
const driver = Schema.Struct({
  driver: Schema.String,
  label: Schema.String,
  fields: Schema.Array(field),
});

export const agentSettingsSpecSchema = Schema.Struct({
  source: Schema.Struct({ tag: Schema.String, commit: Schema.String }),
  general: Schema.Array(field),
  drivers: Schema.Array(driver),
});
export type AgentSettingsField = typeof field.Type;

const values = Schema.JsonObject;
export const agentSettingsSnapshotSchema = Schema.Struct({
  spec: agentSettingsSpecSchema,
  values,
  instances: Schema.Array(
    Schema.Struct({
      id: instanceId,
      driver: Schema.String,
      label: Schema.String,
      values,
    }),
  ),
});
export type AgentSettingsSnapshot = typeof agentSettingsSnapshotSchema.Type;

export const agentSettingsActSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("field"),
    path,
    value: Schema.Json,
    instanceId: Schema.optionalKey(instanceId),
  }),
  Schema.Struct({ kind: Schema.Literal("create-instance"), instanceId, driver: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("remove-instance"), instanceId }),
]);
export type AgentSettingsAct = typeof agentSettingsActSchema.Type;
export type AgentSettingsValue = Schema.Json;
