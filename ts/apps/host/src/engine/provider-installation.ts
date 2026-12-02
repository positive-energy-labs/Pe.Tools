import type { Lane, LaneId } from "@pe/agent-contracts/pea-session";
import { Effect, type Semaphore } from "effect";
import { isAbsolute } from "node:path";
import { AgentSettingsRefusal } from "./agent-settings.ts";
import { withClaudeSetup } from "./claude-setup.ts";
import { withCodexSetup, type makeManagedCodex } from "./codex-setup.ts";
import { validPath } from "./engine-path.ts";
import type { enginePrograms, InstallCandidate } from "./engine-programs.ts";
import type { openEngine } from "./engine.ts";
import { InferencePolicyFailure } from "./inference-policy.ts";
import type { LaneRoute } from "./lanes.ts";
import { binaryPathOf, type providerSettings } from "./provider-setup.ts";
import { withNativeCodexAuth } from "./provider-wire.ts";
import { SettingsWriteTimeout, withSettingsWrite } from "./settings-write.ts";

type Engine = Effect.Success<ReturnType<typeof openEngine>>;
type Programs = Effect.Success<ReturnType<typeof enginePrograms>>;
export const makeProviderInstallation = Effect.fn("InferencePolicy.installation")(function* ({
  engine,
  programs,
  readSettings,
  providerWrites,
  reconcileLanes,
  direct,
  claudeHome,
  codexHome,
  path,
  managedCodex,
}: {
  engine: Engine;
  programs: Programs;
  readSettings: () => Effect.Effect<typeof providerSettings.Type, unknown>;
  providerWrites: Semaphore.Semaphore;
  reconcileLanes: (
    refreshNew?: LaneId,
    scanned?: Effect.Success<ReturnType<Programs["scan"]>>,
    install?: InstallCandidate,
  ) => Effect.Effect<string | undefined, unknown>;
  direct: (name: Lane["engine"]) => LaneRoute;
  claudeHome: string;
  codexHome: string;
  path: string;
  managedCodex: Effect.Success<ReturnType<typeof makeManagedCodex>>;
}) {
  const authBinary = (name: Lane["engine"]) =>
    readSettings().pipe(
      Effect.map(({ providerInstances }) =>
        binaryPathOf(providerInstances[direct(name).instanceId]?.config),
      ),
    );
  const refreshEngine = Effect.fn("InferencePolicy.refreshEngine")(function* (
    name: Lane["engine"],
  ) {
    const { providerInstances } = yield* readSettings();
    const routes = engine.providers.lanes();
    const siblings = routes.filter(
      ({ instanceId, lane }) =>
        lane.engine === name &&
        providerInstances[instanceId] &&
        providerInstances[instanceId].enabled !== false,
    );
    return yield* Effect.forEach(
      siblings,
      ({ instanceId }) =>
        engine.refreshProvider(instanceId).pipe(Effect.orElseSucceed(() => undefined)),
      {
        concurrency: "unbounded",
      },
    );
  });
  const finishInstall = (install: InstallCandidate) =>
    programs
      .scan({ install })
      .pipe(
        Effect.flatMap((scanned) =>
          withSettingsWrite(providerWrites, reconcileLanes(undefined, scanned, install)),
        ),
      );
  const startInstall = (name: Lane["engine"]) =>
    withSettingsWrite(
      providerWrites,
      Effect.suspend(() =>
        programs.isInstalling(name)
          ? new SettingsWriteTimeout({ stage: "waiting" })
          : Effect.sync(() => programs.setInstalling(name, true)),
      ),
    );
  const stopInstall = (name: Lane["engine"]) => programs.setInstalling(name, false);
  const claudeProviders = yield* withClaudeSetup(
    engine.providers,
    direct("claude").instanceId,
    claudeHome,
    path,
    () => authBinary("claude"),
    (committed) => finishInstall({ name: "claude", discover: true, committed }),
    () => startInstall("claude"),
    () => stopInstall("claude"),
  );
  const setBinaryPath = Effect.fn("InferencePolicy.setBinaryPath")(function* (
    name: Lane["engine"],
    input: string,
  ) {
    const path = input.trim();
    if (path && (!isAbsolute(path) || !validPath(path)))
      return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    if (programs.isInstalling(name)) return yield* new SettingsWriteTimeout({ stage: "waiting" });
    const scanned = yield* programs.scan({ choose: { name, path } });
    if (!scanned.length) return yield* new InferencePolicyFailure({ operation: "read" });
    yield* withSettingsWrite(
      providerWrites,
      reconcileLanes(direct(name).instanceId, scanned).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const applied = programs.applied[name].binding;
            const saved = path
              ? applied.source === "chosen" && applied.path === path
              : applied.source === "discovered";
            return saved ? Effect.void : new InferencePolicyFailure({ operation: "write" });
          }),
        ),
      ),
    );
  });
  const codexSetup = yield* withCodexSetup(
    claudeProviders,
    direct("codex").instanceId,
    managedCodex,
    (expected, discover, staged, committed) =>
      finishInstall({ name: "codex", discover, expected, staged, committed }),
    () => startInstall("codex"),
    () => stopInstall("codex"),
  );
  const providers = codexSetup.providers(
    yield* withNativeCodexAuth(claudeProviders, direct("codex").instanceId, codexHome, path, () =>
      authBinary("codex"),
    ),
  );
  return { providers, refreshEngine, setBinaryPath };
});
