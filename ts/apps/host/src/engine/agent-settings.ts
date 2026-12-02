import { randomUUID } from "node:crypto";
import { readCredential, releaseCredential, reveal } from "@pe/host-contracts/credential-read";
import { isCredentialName } from "@pe/agent-contracts/diagnostic-redaction";
import { projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import {
  agentSettingsSpecSchema,
  type AgentSettingsAct,
  type AgentSettingsField,
  type AgentSettingsSnapshot,
  type AgentSettingsValue,
  type ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import { Cause, Context, Effect, Option, Schema, Semaphore } from "effect";
import { laneKeyName } from "../t3-provider-homes.ts";
import generated from "./agent-settings.generated.json" with { type: "json" };
import type { ProviderRuntime } from "./provider-wire.ts";
import { safeKeyFingerprint, engineDiagnostics } from "./diagnostic.ts";
import { GatewaySaveDeadline, SettingsWriteTimeout, withSettingsWrite } from "./settings-write.ts";
import { accountNeedsSignIn } from "./lanes.ts";
import { AuthProgramMissing } from "./engine-path.ts";
import {
  admits,
  gatewayField,
  publicGatewayField,
  projectValues,
  serverSettings,
  type Instance,
} from "./settings-schema.ts";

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
    problem: Schema.Literals([
      "invalid-act",
      "invalid-field",
      "missing-instance",
      "missing-program",
    ]),
  },
) {}

class AgentSettingsUnavailable extends Schema.TaggedError<AgentSettingsUnavailable>()(
  "AgentSettingsUnavailable",
  { operation: Schema.Literals(["read", "update"]), offline: Schema.Boolean },
) {}
const offline = Schema.is(Schema.Struct({ _tag: Schema.Literal("EngineUnavailable") }));
const settingsFailure = (operation: "read" | "update") => (cause: unknown) =>
  new AgentSettingsUnavailable({ operation, offline: offline(cause) });
const updateFailure = (cause: unknown) =>
  cause instanceof AgentSettingsRefusal ||
  cause instanceof SettingsWriteTimeout ||
  cause instanceof GatewaySaveDeadline
    ? cause
    : settingsFailure("update")(cause);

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
  runtime?: () => ProviderRuntime | undefined,
  startup?: () => "checking" | "ready" | "failed",
) {
  const spec = yield* Schema.decodeUnknownEffect(agentSettingsSpecSchema)(generated);
  // A provider edit waits for the preceding read and write to finish within its deadline.
  const providerWrites = yield* Semaphore.make(1);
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
      if (startup?.() === "checking")
        return { ...project({ providerInstances: {} }), startup: "checking" as const };
      const current = yield* settings;
      const snapshot = project(current);
      const port = runtime?.();
      if (!port) return snapshot;
      if (port.checkAppliedPrograms) yield* port.checkAppliedPrograms();
      const { publicText, signInOutput, log } = port.diagnostics ?? engineDiagnostics;
      const gateway = yield* (
        port.inference?.gateway().pipe(Effect.mapError(settingsFailure("read"))) ??
          Effect.succeed(undefined)
      );
      const configuredGateway =
        gateway?.override === "direct" ? "" : gateway?.override || gateway?.firm;
      const [providers, gatewayReading] = yield* Effect.all(
        [
          port.list().pipe(Effect.mapError(settingsFailure("read"))),
          (configuredGateway && port.inference?.gatewayReading(configuredGateway)) ||
            Effect.succeed(undefined),
        ],
        { concurrency: 2 },
      );
      const entries = port.lanes?.() ?? [];
      const programs = {
        codex: port.engineInstallation("codex"),
        claude: port.engineInstallation("claude"),
      };
      const accounts = new Map(
        entries
          .filter(({ lane }) => lane.pays === "subscription")
          .map((entry) => [
            entry.instanceId,
            port.subscriptionAccount
              ? port.subscriptionAccount(entry)
              : providers.find(({ instanceId }) => instanceId === entry.setupInstanceId)?.auth,
          ]),
      );
      const projected = yield* Effect.forEach(
        entries,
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
            const program = programs[lane.engine];
            const installed =
              program.state === "installed"
                ? true
                : program.state === "missing"
                  ? false
                  : undefined;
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
            const canInstall =
              program.state === "missing" &&
              (Boolean(codexSetup || nativeClaude) || directStatus?.setup?.canInstall === true);
            const canSignIn =
              nativeClaude || nativeCodex
                ? installed === true && lane.pays === "subscription"
                : lane.pays === "subscription" && directStatus?.setup?.canAuthenticate === true;
            const [runtimeInstallation, signIn] = yield* Effect.all(
              [
                !codexSetup && (nativeClaude || directStatus?.setup?.canInstall)
                  ? port.installation(setupId).pipe(Effect.orElseSucceed(() => undefined))
                  : Effect.succeed(undefined),
                lane.pays === "subscription" && (nativeClaude || canSignIn)
                  ? port.signIn(setupId).pipe(Effect.orElseSucceed(() => undefined))
                  : Effect.succeed(undefined),
              ],
              { concurrency: 2 },
            );
            const installation = codexSetup ? codexSetup.installation : runtimeInstallation;
            const account = accounts.get(id);
            const accountSignedIn =
              lane.pays === "subscription" &&
              account?.status === "authenticated" &&
              !accountNeedsSignIn(account);
            const status = !enabled
              ? "Disabled"
              : program.state === "checking"
                ? "Checking status"
                : program.state === "unchecked" || !actual
                  ? "Could not check"
                  : installed === false
                    ? "Runtime unavailable"
                    : accountSignedIn
                      ? "Authenticated"
                      : lane.pays === "subscription" && accountNeedsSignIn(account)
                        ? "Sign-in required"
                        : actual.status === "ready"
                          ? "Ready"
                          : "Check required";
            const version = program.state === "installed" ? program.version : undefined;
            const binaryPath =
              lane.pays === "subscription" && lane.via.kind === "direct"
                ? yield* port.inference?.binaryPath?.(lane.engine) ?? Effect.succeed(undefined)
                : undefined;
            const advisory = directStatus?.versionAdvisory;
            const update = directStatus?.updateState;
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
              ...(binaryPath !== undefined ? { binaryPath } : {}),
              ...(accountSignedIn && account.label ? { account: publicText(account.label) } : {}),
              ...(lane.pays === "subscription" ? { signedIn: accountSignedIn } : {}),
              ...(port.inference
                ? {
                    inference: {
                      ...route,
                      gateway: route.gateway ? projectGatewayOrigin(route.gateway) : ("" as const),
                    },
                  }
                : {}),
              ...(keyFingerprint ? { keyFingerprint } : {}),
              ...(actual?.runtimePaths ? { home: actual.runtimePaths.homePath } : {}),
              canInstall,
              canSignIn,
              canSignOut:
                accountSignedIn &&
                (nativeClaude || nativeCodex || (directStatus?.auth.canLogout ?? canSignIn)),
              canUpdate:
                installed === true && (Boolean(codexSetup) || advisory?.canUpdate === true),
              ...(advisory && !codexSetup ? { latestVersion: advisory.latestVersion } : {}),
              ...(update && !codexSetup ? { updateStatus: update.status } : {}),
              ...(installation
                ? {
                    installation: {
                      ...installation,
                      message:
                        installation.phase === "failed"
                          ? installation.message?.startsWith(
                              "No working executable found. Searched:",
                            )
                            ? publicText(installation.message)
                            : "Pea could not install the engine."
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
                  gateway.override === "" || gateway.override === "direct"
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
      .pipe(Effect.flatMap(decodeSettings), Effect.map(project), Effect.mapError(updateFailure));
  });

  const mutate = Effect.fn("AgentSettingsDoor.mutate")(function* (
    act: AgentSettingsAct,
    applied: () => void,
  ) {
    const port = runtime?.();
    const entry = port?.lanes?.().find(({ lane }) => lane.id === act.instanceId);
    if (!entry || !port) return yield* new AgentSettingsRefusal({ problem: "missing-instance" });
    const { instanceId, lane } = entry;
    if (act.kind === "install" && port.engineInstallation(lane.engine).state !== "missing")
      return yield* new AgentSettingsRefusal({ problem: "invalid-act" });
    if (act.kind === "check-again") {
      yield* port
        .act(
          { kind: "refresh-provider", instanceId },
          lane.engine === "codex" ? "codex" : "claudeAgent",
        )
        .pipe(Effect.mapError(updateFailure));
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
          Effect.mapError(updateFailure),
          Effect.ensuring(Effect.sync(() => releaseCredential(slot))),
        );
      applied();
      return project(yield* settings);
    }
    if (
      act.kind === "field" &&
      act.path.length === 1 &&
      act.path[0] === "binaryPath" &&
      port.inference?.setBinaryPath
    ) {
      if (typeof act.value !== "string")
        return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
      yield* port.inference
        .setBinaryPath(lane.engine, act.value)
        .pipe(Effect.mapError(updateFailure));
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
        .pipe(
          Effect.mapError((cause) =>
            cause instanceof AuthProgramMissing
              ? new AgentSettingsRefusal({ problem: "missing-program" })
              : settingsFailure("update")(cause),
          ),
        );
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
          yield* inference.setGateway(act.value).pipe(
            Effect.mapError(updateFailure),
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (error instanceof GatewaySaveDeadline && error.committed) {
                  applied();
                  forgetSends();
                }
              }),
            ),
          );
          forgetSends();
          applied();
          return yield* read().pipe(
            Effect.timeout("4 seconds"),
            Effect.catch(() => new GatewaySaveDeadline({ committed: true })),
            Effect.catchDefect(() => new GatewaySaveDeadline({ committed: true })),
          );
        }
        const { path } = yield* checkedField(spec.general, act);
        const patch = path.reduceRight<Record<string, AgentSettingsValue>>(
          (rest, key, index) => ({ [key]: index === path.length - 1 ? act.value : rest }),
          {},
        );
        const response = yield* withSettingsWrite(providerWrites, update({ patch }));
        applied();
        forgetSends();
        return runtime?.() ? yield* read() : response;
      }
      const port = runtime?.();
      const entry = port?.lanes?.().find(({ lane }) => lane.id === act.instanceId);
      const writes = (entry && port?.providerWrites?.(act, entry)) ?? providerWrites;
      const result = yield* withSettingsWrite(
        writes,
        mutate(act, applied).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              applied();
              if (act.instanceId && act.kind !== "check-again") port?.forgetSend?.(act.instanceId);
            }),
          ),
        ),
      );
      return runtime?.() ? yield* read() : result;
    },
    Effect.catchDefect(settingsFailure("update")),
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () => new SettingsWriteTimeout({ stage: "saving" }),
    }),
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
                  : error instanceof SettingsWriteTimeout
                    ? `${error.stage}-timeout`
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
