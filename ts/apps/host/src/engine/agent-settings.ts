import { randomUUID } from "node:crypto";
import { readCredential, releaseCredential, reveal } from "@pe/host-contracts/credential-read";
import { isCredentialName } from "@pe/agent-contracts/diagnostic-redaction";
import {
  agentSettingsSpecSchema,
  type AgentSettingsAct,
  type AgentSettingsField,
  type AgentSettingsSnapshot,
  type AgentSettingsValue,
  type ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import { Cause, Context, Effect, Option, Schema, Semaphore } from "effect";
import { projectGatewayOrigin, type GatewayDisplay } from "@pe/agent-contracts/gateway";
import { laneKeyName } from "../t3-provider-homes.ts";
import generated from "./agent-settings.generated.json" with { type: "json" };
import { makeGatewayModelReader, type GatewayModelReader } from "./gateway-models.ts";
import type { ProviderRuntime } from "./provider-wire.ts";
import { engineDiagnostics, safeKeyFingerprint } from "./diagnostic.ts";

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
  Schema.Struct({ providerInstances: Schema.Record(Schema.String, instance) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
type Instance = typeof instance.Type;

type ProviderInstanceMutation =
  | { operation: "upsert"; instanceId: string; instance: Instance }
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
    problem: Schema.Literals(["invalid-act", "invalid-field", "missing-instance", "busy"]),
  },
) {}

class AgentSettingsUnavailable extends Schema.TaggedError<AgentSettingsUnavailable>()(
  "AgentSettingsUnavailable",
  { operation: Schema.Literals(["read", "update"]), offline: Schema.Boolean },
) {}
const offline = Schema.is(Schema.Struct({ _tag: Schema.Literal("EngineUnavailable") }));
const settingsFailure = (operation: "read" | "update") => (cause: unknown) =>
  new AgentSettingsUnavailable({ operation, offline: offline(cause) });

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
function projectValues(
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

const gatewayField: AgentSettingsField = {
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
const publicGatewayField = (firm?: GatewayDisplay): AgentSettingsField =>
  firm ? { ...gatewayField, placeholder: firm } : gatewayField;

export const makeAgentSettingsDoor = Effect.fn("AgentSettingsDoor.make")(function* (
  client: T3SettingsClient,
  runtime?: () => ProviderRuntime | undefined,
  readGatewayModels?: GatewayModelReader,
) {
  const spec = yield* Schema.decodeUnknownEffect(agentSettingsSpecSchema)(generated);
  // T3 replaces the whole instance. Extra provider writes are refused while one reads and saves.
  const providerWrites = yield* Semaphore.make(1);
  const gatewayModels =
    readGatewayModels ??
    (yield* Effect.map(
      Effect.cached(Effect.suspend(makeGatewayModelReader)),
      (reader) => (gateway: string) => Effect.flatMap(reader, (read) => read(gateway)),
    ));
  const decodeSettings = Schema.decodeUnknownEffect(serverSettings);
  const settings = Effect.suspend(() => client.getSettings()).pipe(
    Effect.flatMap(decodeSettings),
    Effect.mapError(settingsFailure("read")),
  );
  const project = (current: typeof serverSettings.Type): AgentSettingsSnapshot => ({
    spec,
    ...(runtime?.()?.browserForcedOnByMachine && { browserForcedOnByMachine: true as const }),
    values: projectValues(spec.general, current),
    instances: (runtime?.()?.lanes?.() ?? []).flatMap(({ instanceId, lane, displayName }) => {
      const instance = current.providerInstances[instanceId];
      const driver = spec.drivers.find((definition) => definition.driver === instance?.driver);
      return instance && driver
        ? [
            {
              id: lane.id,
              driver: instance.driver,
              label:
                lane.via.kind === "gateway" ? displayName : (instance.displayName ?? driver.label),
              values: projectValues(driver.fields, instance.config, lane.via.kind === "gateway"),
            },
          ]
        : [];
    }),
  });

  const read = Effect.fn("AgentSettingsDoor.read")(
    function* () {
      const current = yield* settings;
      const snapshot = project(current);
      const port = runtime?.();
      if (!port) return snapshot;
      const { signInOutput, publicText, log } = port.diagnostics ?? engineDiagnostics;
      const gateway = yield* (
        port.inference?.gateway().pipe(Effect.mapError(settingsFailure("read"))) ??
          Effect.succeed(undefined)
      );
      const configuredGateway =
        gateway?.override === "direct" ? "" : gateway?.override || gateway?.firm;
      const [providers, gatewayReading] = yield* Effect.all(
        [
          port.list().pipe(Effect.mapError(settingsFailure("read"))),
          configuredGateway ? gatewayModels(configuredGateway) : Effect.succeed(undefined),
        ],
        { concurrency: 2 },
      );
      const projected = yield* Effect.forEach(
        port.lanes?.() ?? [],
        (entry) =>
          Effect.gen(function* () {
            const {
              instanceId: id,
              setupInstanceId: setupId,
              lane,
              route,
              missingKey,
              displayName,
            } = entry;
            const driver = lane.engine === "codex" ? "codex" : "claudeAgent";
            const directStatus = providers.find((row) => row.instanceId === setupId);
            const actual = providers.find((row) => row.instanceId === id);
            const installed = directStatus?.installed || actual?.installed;
            const saved = Object.hasOwn(current.providerInstances, id)
              ? current.providerInstances[id]
              : undefined;
            const keyFingerprint =
              lane.pays === "firm-key" || lane.pays === "personal-key"
                ? safeKeyFingerprint(
                    yield* (
                      port.inference?.keyFingerprint?.(entry, saved?.environment) ??
                        Effect.succeed(undefined)
                    ),
                  )
                : undefined;
            const definition = spec.drivers.find((row) => row.driver === driver);
            const label = definition?.label ?? driver;
            const enabled = saved?.enabled ?? actual?.enabled ?? false;
            const nativeClaude = port.nativeClaude === setupId;
            const nativeCodex = port.nativeCodex === setupId;
            const codexSetup = lane.engine === "codex" ? port.codexSetup?.() : undefined;
            const canInstall = codexSetup
              ? codexSetup.source === undefined
              : (nativeClaude && !installed) || actual?.setup?.canInstall === true;
            const canSignIn =
              nativeClaude || nativeCodex
                ? installed === true && lane.pays === "subscription"
                : lane.pays === "subscription" && directStatus?.setup?.canAuthenticate === true;
            const [runtimeInstallation, signIn] = yield* Effect.all(
              [
                !codexSetup && (nativeClaude || canInstall)
                  ? port.installation(setupId).pipe(Effect.orElseSucceed(() => undefined))
                  : Effect.succeed(undefined),
                nativeClaude || canSignIn
                  ? port.signIn(setupId).pipe(Effect.orElseSucceed(() => undefined))
                  : Effect.succeed(undefined),
              ],
              { concurrency: 2 },
            );
            const installation = codexSetup ? codexSetup.installation : runtimeInstallation;
            const signedIn = actual?.auth.status === "authenticated";
            const accountSignedIn =
              lane.pays === "subscription" &&
              (signIn?.phase === "succeeded" || directStatus?.auth.status === "authenticated");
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
            const version = actual?.installedVersion ?? actual?.version;
            const advisory = actual?.versionAdvisory;
            const update = actual?.updateState;
            for (const detail of [update?.message, installation?.message, signIn?.message])
              if (detail) yield* log(detail);
            return {
              id: lane.id,
              driver,
              label,
              enabled,
              status,
              displayName:
                lane.via.kind === "gateway"
                  ? displayName
                  : (saved?.displayName ?? actual?.displayName ?? label),
              mark: lane.engine,
              lockedFields: port.inference
                ? (definition?.fields.map(({ path }) => path[0]!) ?? [])
                : [],
              values: projectValues(
                definition?.fields ?? [],
                saved?.config,
                lane.via.kind === "gateway",
              ),
              ...(installed !== undefined ? { installed } : {}),
              ...(version ? { version } : {}),
              ...(actual?.auth.label ? { account: publicText(actual.auth.label) } : {}),
              signedIn: accountSignedIn,
              ...(port.inference
                ? {
                    inference: {
                      credential: route.credential,
                      gateway: route.gateway ? projectGatewayOrigin(route.gateway) : ("" as const),
                    },
                  }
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
              ...(update && codexSetup?.source !== "pe" ? { updateStatus: update.status } : {}),
              ...(installation
                ? {
                    installation: {
                      ...installation,
                      message:
                        installation.phase === "failed"
                          ? "Pea could not install the engine."
                          : null,
                    },
                  }
                : {}),
              ...(signIn
                ? {
                    signIn: {
                      ...signIn,
                      message: signIn.phase === "failed" ? "Pea could not sign in." : null,
                      ...(signIn.interaction?.type === "terminal"
                        ? {
                            interaction: {
                              ...signIn.interaction,
                              output: signInOutput(signIn.interaction.output),
                            },
                          }
                        : {}),
                    },
                  }
                : {}),
              ...(keyFingerprint ? { keyFingerprint } : {}),
              environment: (missingKey
                ? []
                : port.inference
                  ? (saved?.environment ?? []).filter(
                      ({ name }) =>
                        lane.pays === "personal-key" &&
                        name.toUpperCase() === laneKeyName[lane.engine],
                    )
                  : (saved?.environment ?? [])
              ).map(({ name, value, sensitive, valueRedacted, secret }) =>
                sensitive ||
                valueRedacted ||
                secret ||
                name.toUpperCase() === laneKeyName.codex ||
                name.toUpperCase() === laneKeyName.claude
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
                  publicGatewayField(gateway.firm ? projectGatewayOrigin(gateway.firm) : undefined),
                  ...snapshot.spec.general,
                ],
              },
              values: {
                ...snapshot.values,
                inferenceGateway:
                  gateway.override === "direct" || gateway.override === ""
                    ? gateway.override
                    : projectGatewayOrigin(gateway.override),
              },
            }
          : {}),
        providers: projected,
        ...(gatewayReading
          ? {
              gatewayProbe: {
                gateway: projectGatewayOrigin(gatewayReading.gateway),
                hasModels: gatewayReading.models.length > 0,
              },
            }
          : {}),
      } satisfies AgentSettingsSnapshot;
    },
    Effect.catchDefect(settingsFailure("read")),
  );

  const update = Effect.fn("AgentSettingsDoor.update")(function* (
    input: Parameters<T3SettingsClient["updateSettings"]>[0],
  ) {
    return yield* client
      .updateSettings(input)
      .pipe(
        Effect.flatMap(decodeSettings),
        Effect.map(project),
        Effect.mapError(settingsFailure("update")),
      );
  });

  const mutate = Effect.fn("AgentSettingsDoor.mutate")(function* (
    act: AgentSettingsAct,
    applied: () => void,
  ) {
    const port = runtime?.();
    const entry = port?.lanes?.().find(({ lane }) => lane.id === act.instanceId);
    if (!entry || !port) return yield* new AgentSettingsRefusal({ problem: "missing-instance" });
    const { instanceId, lane } = entry;
    if (act.kind === "check-again") {
      if (entry.unavailable && port.inference?.retryUnavailable) {
        yield* port.inference.retryUnavailable().pipe(Effect.mapError(settingsFailure("update")));
        applied();
        return project(yield* settings);
      }
      yield* port
        .act(
          { kind: "refresh-provider", instanceId },
          lane.engine === "codex" ? "codex" : "claudeAgent",
        )
        .pipe(Effect.mapError(settingsFailure("update")));
      applied();
      return project(yield* settings);
    }
    if (port.inference && (act.kind === "set-environment" || act.kind === "remove-environment")) {
      if (act.name.toUpperCase() !== laneKeyName[lane.engine])
        return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
      const slot = `provider:settings-request:${randomUUID()}`;
      yield* port.inference
        .setKey(
          entry,
          readCredential(slot, () =>
            act.kind === "set-environment" ? act.value.trim() || undefined : undefined,
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause instanceof AgentSettingsRefusal ? cause : settingsFailure("update")(cause),
          ),
          Effect.ensuring(Effect.sync(() => releaseCredential(slot))),
        );
      applied();
      return project(yield* settings);
    }
    if (
      port.inference &&
      (act.kind === "field" || (entry.missingKey && act.kind === "enable-provider"))
    )
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });

    const { providerInstances } = yield* settings;
    const current = providerInstances[instanceId] ?? {
      driver: lane.engine === "codex" ? "codex" : "claudeAgent",
      enabled:
        (yield* port.list().pipe(Effect.mapError(settingsFailure("read")))).find(
          (provider) => provider.instanceId === instanceId,
        )?.enabled ?? false,
    };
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
      const { name } = act;
      const slot = `provider:environment:${instanceId}:${name}`;
      if (act.kind === "remove-environment") releaseCredential(slot);
      const environment = (current.environment ?? []).filter((entry) => entry.name !== name);
      return yield* save({
        ...current,
        environment:
          act.kind === "set-environment"
            ? [
                ...environment,
                {
                  name,
                  value:
                    act.secret || isCredentialName(name)
                      ? reveal(readCredential(slot, () => act.value))
                      : act.value,
                  sensitive: act.secret,
                },
              ]
            : environment,
      });
    }
    if (act.kind !== "field") {
      yield* port
        .act(
          {
            ...act,
            instanceId: act.kind === "refresh-provider" ? instanceId : entry.setupInstanceId,
          },
          current.driver,
        )
        .pipe(Effect.mapError(settingsFailure("update")));
      applied();
      return project(yield* settings);
    }
    const driver = spec.drivers.find((driver) => driver.driver === current.driver);
    const field = yield* checkedField(driver?.fields ?? [], act);
    const [key] = field.path;
    const siblings = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
      current.config ?? {},
    ).pipe(Effect.mapError(settingsFailure("update")));
    const config = { ...siblings, [key]: act.value };
    if (!field.secret && field.omitWhenEmpty && act.value === "") delete config[key];
    return yield* save({ ...current, config });
  });

  // Any Settings act that is not tied to one provider drops every remembered send.
  const forgetSends = () => {
    const port = runtime?.();
    for (const { lane } of port?.lanes?.() ?? []) port?.forgetSend?.(lane.id);
  };

  const runAct = Effect.fn("AgentSettingsDoor.apply")(
    function* (act: AgentSettingsAct, applied: () => void) {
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
                cause instanceof AgentSettingsRefusal ? cause : settingsFailure("update")(cause),
              ),
            );
          forgetSends();
          applied();
          return yield* read();
        }
        const { path } = yield* checkedField(spec.general, act);
        const patch = path.reduceRight<Record<string, AgentSettingsValue>>(
          (rest, key, index) => ({ [key]: index === path.length - 1 ? act.value : rest }),
          {},
        );
        const response = yield* update({ patch });
        applied();
        forgetSends();
        return runtime?.() ? yield* read() : response;
      }
      const port = runtime?.();
      const writes = port?.providerWrites ?? providerWrites;
      const result = yield* writes.withPermitsIfAvailable(1)(
        mutate(act, applied).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              applied();
              if (act.instanceId && act.kind !== "check-again") port?.forgetSend?.(act.instanceId);
            }),
          ),
        ),
      );
      if (Option.isNone(result)) return yield* new AgentSettingsRefusal({ problem: "busy" });
      return runtime?.() ? yield* read() : result.value;
    },
    Effect.catchDefect(settingsFailure("update")),
  );
  return {
    read,
    act: Effect.fn("AgentSettingsDoor.act")(function* (act: AgentSettingsAct) {
      const port = runtime?.();
      const entry = port?.lanes?.().find(({ lane }) => lane.id === act.instanceId);
      const diagnostics = port?.diagnostics ?? engineDiagnostics;
      const gateway =
        act.kind === "field" &&
        act.instanceId === undefined &&
        act.path.length === 1 &&
        act.path[0] === gatewayField.path[0];
      const action = gateway
        ? typeof act.value === "string" && !act.value.trim()
          ? "clear-gateway"
          : "set-gateway"
        : act.kind === "enable-provider"
          ? act.enabled
            ? "switch-on"
            : "switch-off"
          : act.kind === "set-environment" && entry?.lane.pays === "personal-key"
            ? entry.missingKey
              ? "save-key"
              : "replace-key"
            : act.kind === "remove-environment" && entry?.lane.pays === "personal-key"
              ? "remove-key"
              : act.kind;
      let applied = false;
      const markApplied = () => {
        applied = true;
      };
      return yield* runAct(act, markApplied).pipe(
        Effect.onExit((exit) => {
          const error =
            exit._tag === "Failure"
              ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
              : undefined;
          return diagnostics.event("settings-act", {
            act: action,
            setupId: entry?.lane.id,
            runtimeSetupId:
              entry?.setupInstanceId !== entry?.lane.id ? entry?.setupInstanceId : undefined,
            operationId:
              act.kind === "cancel-install" &&
              /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(act.operationId)
                ? act.operationId
                : undefined,
            engine: entry?.lane.engine,
            payer: entry?.lane.pays,
            route: entry?.lane.via.kind,
            outcome:
              exit._tag === "Success"
                ? "accepted"
                : Cause.hasInterruptsOnly(exit.cause)
                  ? "interrupted"
                  : error instanceof AgentSettingsRefusal
                    ? "refused"
                    : "failed",
            stage: applied ? "read-back" : "apply",
            cause:
              error instanceof AgentSettingsRefusal
                ? error.problem
                : error instanceof AgentSettingsUnavailable
                  ? error.offline
                    ? "engine-unavailable"
                    : error.operation
                  : exit._tag === "Failure"
                    ? "unexpected"
                    : undefined,
          });
        }),
      );
    }),
  };
});

/** S1 supplies this service only for a host composed with the T3 sidecar. */
export class AgentSettingsDoor extends Context.Service<
  AgentSettingsDoor,
  Effect.Success<ReturnType<typeof makeAgentSettingsDoor>>
>()("pe/AgentSettingsDoor") {}
