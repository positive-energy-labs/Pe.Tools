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
const optional = Schema.optionalKey;
const shortText = Schema.String.check(Schema.isMaxLength(16_384));
const signInUrl = shortText.check(Schema.isPattern(/^https?:\/\//i));
const environmentName = Schema.String.check(Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/));
export const providerSignIn = Schema.Struct({
  phase: Schema.Literals([
    "idle",
    "starting",
    "waiting",
    "verifying",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  flowId: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  methods: optional(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))),
  interaction: optional(
    Schema.NullOr(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("browser"),
          id: Schema.String,
          url: signInUrl,
          requiresConsent: Schema.Boolean,
          acceptsCallback: optional(Schema.Boolean),
        }),
        Schema.Struct({
          type: Schema.Literal("deviceCode"),
          id: Schema.String,
          url: signInUrl,
          userCode: Schema.String,
        }),
        Schema.Struct({
          type: Schema.Literal("terminal"),
          id: Schema.String,
          output: Schema.String,
        }),
        Schema.Struct({
          type: Schema.Literal("credentials"),
          id: Schema.String,
          fields: Schema.Array(
            Schema.Struct({ name: Schema.String, label: Schema.String, secret: Schema.Boolean }),
          ),
        }),
      ]),
    ),
  ),
});
export const providerInstallation = Schema.Struct({
  phase: Schema.Literals([
    "idle",
    "downloading",
    "extracting",
    "verifying",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  operationId: Schema.NullOr(Schema.String),
  downloadedBytes: Schema.Int,
  totalBytes: Schema.NullOr(Schema.Int),
  version: Schema.NullOr(Schema.String),
  installedVersion: Schema.NullOr(Schema.String),
  canRemove: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
});
export const providerReading = Schema.Struct({
  id: instanceId,
  driver: Schema.String,
  label: Schema.String,
  displayName: Schema.String,
  mark: optional(Schema.Literals(["codex", "claude"])),
  lockedFields: optional(Schema.Array(Schema.String)),
  values,
  enabled: Schema.Boolean,
  installed: optional(Schema.Boolean),
  version: optional(Schema.NullOr(Schema.String)),
  status: optional(Schema.String),
  detail: optional(Schema.String),
  account: optional(Schema.String),
  signedIn: optional(Schema.Boolean),
  inference: optional(
    Schema.Struct({
      credential: Schema.Literals([
        "subscription",
        "personal-key",
        "gateway-key",
        "firm-key",
        "none",
      ]),
      gateway: Schema.String,
      pending: Schema.Boolean,
      modelUnavailableReason: optional(Schema.String),
    }),
  ),
  home: optional(Schema.String),
  canSignIn: Schema.Boolean,
  canSignOut: Schema.Boolean,
  canInstall: Schema.Boolean,
  canUpdate: Schema.Boolean,
  updateStatus: optional(Schema.String),
  updateDetail: optional(Schema.NullOr(Schema.String)),
  latestVersion: optional(Schema.NullOr(Schema.String)),
  installation: optional(providerInstallation),
  signIn: optional(providerSignIn),
  environment: Schema.Array(
    Schema.Struct({
      name: environmentName,
      value: optional(Schema.String),
      secret: Schema.Boolean,
    }),
  ),
});
export type ProviderReading = typeof providerReading.Type;
export type ProviderSignIn = typeof providerSignIn.Type;
export type ProviderInstallation = typeof providerInstallation.Type;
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
  providers: optional(Schema.Array(providerReading)),
  gatewayModels: optional(
    Schema.Struct({
      gateway: Schema.String,
      models: Schema.Array(
        Schema.Struct({
          id: Schema.NonEmptyString,
          providerId: optional(Schema.String),
          requiresClientAuth: optional(Schema.Boolean),
          locked: optional(Schema.Union([Schema.Boolean, Schema.Literal("malformed")])),
          endpoints: optional(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
});
export type AgentSettingsSnapshot = typeof agentSettingsSnapshotSchema.Type;

const providerSimpleAct = Schema.Struct({
  kind: Schema.Literals([
    "install",
    "remove-installation",
    "update-runtime",
    "sign-out",
    "refresh-provider",
  ]),
  instanceId,
});
const signInReply = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("browser"),
    action: Schema.Literals(["accept", "decline"]),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal"),
    data: Schema.String.check(Schema.isMaxLength(4_096)),
  }),
  Schema.Struct({
    type: Schema.Literal("credentials"),
    values: Schema.Record(Schema.String, shortText).check(Schema.isMaxProperties(16)),
  }),
]);
export const providerActSchema = Schema.Union([
  providerSimpleAct,
  Schema.Struct({ kind: Schema.Literal("enable-provider"), instanceId, enabled: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("name-provider"),
    instanceId,
    name: Schema.String.check(Schema.isMaxLength(256)),
  }),
  Schema.Struct({
    kind: Schema.Literal("set-environment"),
    instanceId,
    name: environmentName,
    value: shortText,
    secret: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("remove-environment"), instanceId, name: environmentName }),
  Schema.Struct({
    kind: Schema.Literal("cancel-install"),
    instanceId,
    operationId: Schema.NonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("sign-in"),
    instanceId,
    methodId: optional(Schema.NonEmptyString),
  }),
  Schema.Struct({
    kind: Schema.Literal("cancel-sign-in"),
    instanceId,
    flowId: Schema.NonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("finish-sign-in"),
    instanceId,
    flowId: Schema.NonEmptyString,
    callbackUrl: shortText,
  }),
  Schema.Struct({
    kind: Schema.Literal("reply-sign-in"),
    instanceId,
    flowId: Schema.NonEmptyString,
    interactionId: Schema.NonEmptyString,
    response: signInReply,
  }),
]);
export type ProviderAct = typeof providerActSchema.Type;
export const agentSettingsActSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("field"),
    path,
    value: Schema.Json,
    instanceId: Schema.optionalKey(instanceId),
  }),
  Schema.Struct({ kind: Schema.Literal("create-instance"), instanceId, driver: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("remove-instance"), instanceId }),
  providerActSchema,
]);
export type AgentSettingsAct = typeof agentSettingsActSchema.Type;
export type AgentSettingsValue = Schema.Json;
