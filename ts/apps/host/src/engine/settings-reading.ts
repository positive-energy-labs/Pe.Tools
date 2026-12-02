import { projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import {
  type agentSettingsSpecSchema,
  type AgentSettingsSnapshot,
  type ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import { Effect } from "effect";
import { laneKeyName } from "../t3-provider-homes.ts";
import { engineDiagnostics, safeKeyFingerprint } from "./diagnostic.ts";
import { accountNeedsSignIn } from "./lanes.ts";
import type { ProviderRuntime } from "./provider-wire.ts";
import { projectValues, publicGatewayField, type serverSettings } from "./settings-schema.ts";

export function settingsReading<E>(
  spec: typeof agentSettingsSpecSchema.Type,
  settings: Effect.Effect<typeof serverSettings.Type, E>,
  readFailure: (error: unknown) => E,
  runtime?: () => ProviderRuntime | undefined,
  startup?: () => "checking" | "ready" | "failed",
) {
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
        port.inference?.gateway().pipe(Effect.mapError(readFailure)) ?? Effect.succeed(undefined)
      );
      const configuredGateway =
        gateway?.override === "direct" ? "" : gateway?.override || gateway?.firm;
      const [providers, gatewayReading] = yield* Effect.all(
        [
          port.list().pipe(Effect.mapError(readFailure)),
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
                ? (definition?.fields.map(({ path: [field] }) => field) ?? [])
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
    Effect.catchDefect((error) => Effect.fail(readFailure(error))),
  );

  return { project, read };
}
