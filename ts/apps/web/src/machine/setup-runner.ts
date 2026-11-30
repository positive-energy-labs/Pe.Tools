import type {
  AgentSettingsAct,
  AgentSettingsSnapshot,
  ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import {
  canonicalGatewayUrl,
  gatewayHost,
  isProviderInstalling,
  isProviderReady,
  isProviderSigningIn,
  parseSetupGatewayUrl,
  readGatewayState,
  visibleProviders,
  type OfferedModel,
} from "./provider-model";

export type SetupPath = "gateway" | "subscription" | "personal-key";
export type SetupStepId = "route" | "install" | "credential" | "tools" | "check";
type SetupStepState = "queued" | "busy" | "receipt" | "error";

export type SetupStepStatus = {
  readonly id: SetupStepId;
  readonly label: string;
  readonly state: SetupStepState;
  readonly fact: string | null;
};

export type SetupRunConfig = {
  readonly path: SetupPath;
  readonly instanceId: string;
  readonly gatewayUrl: string;
  readonly apiKey: string;
  readonly allowReplaceKey?: boolean;
};

export type SetupRunOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly failedStep: SetupStepId; readonly reason: string }
  | { readonly ok: false; readonly cancelled: true };

export type AdmittedHostWork = {
  readonly kind: "install" | "sign-in";
  readonly instanceId: string;
  readonly engineName: string;
  readonly operationId?: string;
  readonly startedByThisRun?: boolean;
};

export type SetupRunnerDeps = {
  readonly act: (act: AgentSettingsAct, signal?: AbortSignal) => Promise<AgentSettingsSnapshot>;
  readonly read: (signal?: AbortSignal) => Promise<AgentSettingsSnapshot | null | undefined>;
  readonly readModels: () => readonly OfferedModel[] | undefined;
  readonly onSteps: (steps: readonly SetupStepStatus[]) => void;
  readonly onKeyWriteSettled?: () => void;
  readonly onHostWork?: (work: AdmittedHostWork | null) => void;
  readonly signal: AbortSignal;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly actTimeoutMs?: number;
  readonly routeTimeoutMs?: number;
  readonly installTimeoutMs?: number;
  readonly signInTimeoutMs?: number;
  readonly checkTimeoutMs?: number;
};

export const STEP_RETRY_SHORT: Record<SetupStepId, string> = {
  route: "route",
  install: "install",
  credential: "sign-in",
  tools: "tools",
  check: "check",
};

export function findProvider(
  snapshot: AgentSettingsSnapshot | null | undefined,
  instanceId: string,
): ProviderReading | undefined {
  return snapshot?.providers?.find((provider) => provider.id === instanceId);
}

export function defaultSetupEngineId(snapshot: AgentSettingsSnapshot): string {
  const providers = visibleProviders(snapshot);
  const codex = providers.find((p) => p.id === "codex");
  const claude = providers.find((p) => p.id === "pea-claude");
  if (codex?.installed) return codex.id;
  if (claude?.installed) return claude.id;
  return codex?.id ?? claude?.id ?? providers[0]?.id ?? "codex";
}

export function engineDisplayName(snapshot: AgentSettingsSnapshot, instanceId: string): string {
  return (
    findProvider(snapshot, instanceId)?.displayName ??
    (instanceId === "pea-claude" ? "Claude" : "Codex")
  );
}

function canonicalOverride(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "direct") return trimmed;
  return canonicalGatewayUrl(trimmed) ?? trimmed;
}

function hasGatewayModelsFor(snapshot: AgentSettingsSnapshot, canonicalTarget: string): boolean {
  const reading = snapshot.gatewayModels;
  if (!reading || reading.models.length === 0) return false;
  return canonicalGatewayUrl(reading.gateway) === canonicalTarget;
}

function isRouteVerified(
  snapshot: AgentSettingsSnapshot,
  instanceId: string,
  canonicalTarget: string,
): boolean {
  const provider = findProvider(snapshot, instanceId);
  if (!provider?.inference?.gateway || provider.inference.pending) return false;
  if (canonicalGatewayUrl(provider.inference.gateway) !== canonicalTarget) return false;
  return hasGatewayModelsFor(snapshot, canonicalTarget);
}

function installStepLabel(provider: ProviderReading | undefined, name: string): string {
  if (provider && !provider.enabled) {
    return provider.installed === true ? `enable ${name}` : `enable & install ${name}`;
  }
  return `install ${name}`;
}

function installFact(provider: ProviderReading | undefined): string | null {
  if (!provider) return null;
  if (!provider.enabled && provider.installed === true) return "disabled";
  if (provider.installed) return provider.version ? `v${provider.version}` : "installed";
  if (isProviderInstalling(provider)) {
    const inst = provider.installation!;
    if (inst.phase === "downloading" && inst.totalBytes && inst.totalBytes > 0) {
      const pct = Math.min(100, Math.round((inst.downloadedBytes / inst.totalBytes) * 100));
      return `downloading ${pct}%`;
    }
    return inst.message ?? inst.phase;
  }
  return !provider.enabled ? "disabled · not installed" : "not installed";
}

export function apiKeyVarName(provider: ProviderReading | undefined): string {
  return provider?.driver === "codex" || provider?.mark === "codex"
    ? "OPENAI_API_KEY"
    : "ANTHROPIC_API_KEY";
}

export function hasSavedApiKey(provider: ProviderReading | undefined): boolean {
  if (!provider) return false;
  if (provider.inference?.credential === "personal-key") return true;
  const keyName = apiKeyVarName(provider);
  return provider.environment.some(
    (entry) =>
      entry.name.toUpperCase() === keyName && (entry.secret || Boolean(entry.value?.trim())),
  );
}

function savedKeyFact(provider: ProviderReading | undefined): string {
  const active = provider?.inference?.credential;
  if (active === "subscription") return "saved (subscription takes precedence)";
  if (active === "gateway-key") return "saved (gateway key takes precedence)";
  if (active === "firm-key") return "saved (firm key takes precedence)";
  return "saved";
}

function credentialFact(path: SetupPath, provider: ProviderReading | undefined): string | null {
  if (!provider) return null;
  if (path === "subscription") {
    if (provider.signedIn || provider.inference?.credential === "subscription") {
      return provider.account ?? "signed in";
    }
    if (isProviderSigningIn(provider)) {
      return provider.signIn?.message ?? "waiting for sign-in";
    }
    return "sign-in needed";
  }
  if (path === "personal-key") {
    return hasSavedApiKey(provider) ? savedKeyFact(provider) : null;
  }
  return null;
}

export function buildInitialSteps(
  snapshot: AgentSettingsSnapshot,
  config: SetupRunConfig,
  models?: readonly OfferedModel[],
): SetupStepStatus[] {
  const provider = findProvider(snapshot, config.instanceId);
  const name = engineDisplayName(snapshot, config.instanceId);
  const gateway = readGatewayState(snapshot);
  const rawGateway = config.gatewayUrl || gateway.configured;
  const targetGateway = parseSetupGatewayUrl(rawGateway);
  const installed = Boolean(provider?.enabled && provider.installed === true);
  const ready = Boolean(provider && isProviderReady(provider, models));

  if (config.path === "gateway") {
    const appliedMatch = Boolean(
      targetGateway && isRouteVerified(snapshot, config.instanceId, targetGateway),
    );
    const hasTools = Boolean(
      targetGateway &&
      provider?.inference?.gateway &&
      canonicalGatewayUrl(provider.inference.gateway) === targetGateway,
    );
    return [
      {
        id: "route",
        label: "set route",
        state: appliedMatch ? "receipt" : "queued",
        fact: targetGateway ? gatewayHost(targetGateway) : null,
      },
      {
        id: "install",
        label: installStepLabel(provider, name),
        state: installed
          ? "receipt"
          : isProviderInstalling(provider ?? ({} as ProviderReading))
            ? "busy"
            : "queued",
        fact: installFact(provider),
      },
      {
        id: "tools",
        label: "gateway tools",
        state: hasTools ? "receipt" : "queued",
        fact: "configured",
      },
      {
        id: "check",
        label: "check ready",
        state: ready ? "receipt" : "queued",
        fact: ready ? "ready" : null,
      },
    ];
  }

  const hasCred =
    config.path === "subscription"
      ? Boolean(provider?.signedIn || provider?.inference?.credential === "subscription")
      : Boolean(!config.apiKey.trim() && hasSavedApiKey(provider));

  return [
    {
      id: "install",
      label: installStepLabel(provider, name),
      state: installed
        ? "receipt"
        : isProviderInstalling(provider ?? ({} as ProviderReading))
          ? "busy"
          : "queued",
      fact: installFact(provider),
    },
    {
      id: "credential",
      label: config.path === "subscription" ? "sign in" : "API key",
      state: hasCred
        ? "receipt"
        : isProviderSigningIn(provider ?? ({} as ProviderReading))
          ? "busy"
          : "queued",
      fact: credentialFact(config.path, provider),
    },
    {
      id: "check",
      label: "check ready",
      state: ready ? "receipt" : "queued",
      fact: ready ? "ready" : null,
    },
  ];
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function errorMessage(caught: unknown, fallback: string, redactSecret?: string): string {
  if (caught instanceof Error && caught.message.trim()) {
    if (redactSecret && caught.message.includes(redactSecret)) {
      return fallback;
    }
    return caught.message;
  }
  return fallback;
}

function isTransientModelUnavailableReason(reason: string): boolean {
  const lower = reason.toLowerCase();
  return (
    lower.includes("did not answer the model-list request") ||
    lower.includes("model catalog is unavailable") ||
    lower.includes("engine runtime is unavailable")
  );
}

function readinessFailureReason(
  provider: ProviderReading | undefined,
  models: readonly OfferedModel[] | undefined,
): string {
  if (!provider) return "Engine status is unavailable.";
  if (!provider.enabled) return `${provider.displayName} is disabled.`;
  if (provider.installed !== true) return `${provider.displayName} is not installed.`;
  if (provider.inference?.modelUnavailableReason) return provider.inference.modelUnavailableReason;
  if (provider.inference?.pending) return "Route change did not finish applying.";
  if (provider.inference?.credential === "none") return "No credential configured.";
  if (provider.detail) return provider.detail;
  if (models !== undefined && !models.some((m) => m.instanceId === provider.id && m.enabled)) {
    return "Host offered no model for this engine.";
  }
  return `${provider.displayName} is not ready yet.`;
}

class RunCancelledError extends Error {
  constructor() {
    super("Setup cancelled.");
  }
}

class RunTimeoutError extends Error {
  constructor() {
    super("Timed out waiting for host.");
  }
}

async function runBounded<T>(
  timeoutMs: number,
  parent: AbortSignal,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parent.aborted) throw new RunCancelledError();
  const local = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onParentAbort: (() => void) | undefined;

  const aborted = new Promise<never>((_resolve, reject) => {
    const rejectWithReason = () => {
      reject(local.signal.reason instanceof Error ? local.signal.reason : new RunCancelledError());
    };
    local.signal.addEventListener("abort", rejectWithReason, { once: true });
    onParentAbort = () => local.abort(new RunCancelledError());
    parent.addEventListener("abort", onParentAbort, { once: true });
    if (timeoutMs <= 0) {
      local.abort(new RunTimeoutError());
    } else {
      timer = setTimeout(() => local.abort(new RunTimeoutError()), timeoutMs);
    }
  });

  try {
    return await Promise.race([fn(local.signal), aborted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onParentAbort) parent.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Runs real host setup acts in order, skips already-satisfied steps, updates step marks in place,
 * and stops at the first failure with that step's exact host reason.
 */
export async function runSetupSteps(
  initialSnapshot: AgentSettingsSnapshot,
  config: SetupRunConfig,
  deps: SetupRunnerDeps,
): Promise<SetupRunOutcome> {
  const sleep = deps.sleep ?? defaultSleep;
  const pollMs = deps.pollIntervalMs ?? 1000;
  const actTimeoutMs = deps.actTimeoutMs ?? 20_000;
  const routeTimeoutMs = deps.routeTimeoutMs ?? 30_000;
  const installTimeoutMs = deps.installTimeoutMs ?? 480_000;
  const signInTimeoutMs = deps.signInTimeoutMs ?? 600_000;
  const checkTimeoutMs = deps.checkTimeoutMs ?? 25_000;

  let snapshot: AgentSettingsSnapshot = initialSnapshot;
  const steps = buildInitialSteps(snapshot, config, deps.readModels()).map((step) => ({ ...step }));
  const emit = () => deps.onSteps(steps.map((step) => ({ ...step })));
  emit();

  const updateStep = (id: SetupStepId, state: SetupStepState, fact: string | null) => {
    const entry = steps.find((step) => step.id === id);
    if (!entry) return;
    entry.state = state;
    entry.fact = fact;
    emit();
  };

  const fail = (id: SetupStepId, reason: string): SetupRunOutcome => {
    updateStep(id, "error", reason);
    return { ok: false, failedStep: id, reason };
  };

  const boundedRead = (remainingMs: number) =>
    runBounded(Math.max(1, remainingMs), deps.signal, (sig) => deps.read(sig));

  const boundedAct = (action: AgentSettingsAct, remainingMs = actTimeoutMs) =>
    runBounded(Math.max(1, remainingMs), deps.signal, (sig) => deps.act(action, sig));

  const pollUntil = async (
    timeoutMs: number,
    check: (
      snap: AgentSettingsSnapshot,
      models: readonly OfferedModel[] | undefined,
    ) => "done" | { fail: string } | { wait: string | null },
    stepId: SetupStepId,
  ): Promise<{ ok: true } | { ok: false; reason: string } | { cancelled: true }> => {
    const deadline = Date.now() + timeoutMs;
    while (!deps.signal.aborted) {
      const remaining = deadline - Date.now();
      let next: AgentSettingsSnapshot | null | undefined;
      try {
        next = await boundedRead(Math.max(1, remaining));
      } catch (caught) {
        if (caught instanceof RunCancelledError || deps.signal.aborted) {
          return { cancelled: true };
        }
        if (caught instanceof RunTimeoutError) {
          return { ok: false, reason: "Timed out waiting for host." };
        }
        if (Date.now() >= deadline) {
          return { ok: false, reason: errorMessage(caught, "Timed out waiting for host.") };
        }
      }
      if (deps.signal.aborted) return { cancelled: true };
      if (next) snapshot = next;
      const verdict = check(snapshot, deps.readModels());
      if (verdict === "done") return { ok: true };
      if ("fail" in verdict) return { ok: false, reason: verdict.fail };
      if (verdict.wait !== null) updateStep(stepId, "busy", verdict.wait);
      const waitLeft = deadline - Date.now();
      if (waitLeft <= 0) return { ok: false, reason: "Timed out waiting for host." };
      await sleep(Math.min(pollMs, waitLeft), deps.signal);
    }
    return { cancelled: true };
  };

  const initialGateway = readGatewayState(initialSnapshot);
  const drawnOverride = canonicalOverride(initialGateway.override);
  const targetGateway = parseSetupGatewayUrl(config.gatewayUrl || initialGateway.configured);

  for (const step of steps) {
    if (deps.signal.aborted) return { ok: false, cancelled: true };

    if (step.id === "route") {
      if (!targetGateway) {
        return fail("route", "Enter a full https:// gateway address.");
      }
      if (isRouteVerified(snapshot, config.instanceId, targetGateway)) {
        updateStep("route", "receipt", gatewayHost(targetGateway));
        continue;
      }

      updateStep("route", "busy", gatewayHost(targetGateway));
      const routeDeadline = Date.now() + routeTimeoutMs;
      const routeRemaining = () => Math.max(1, routeDeadline - Date.now());

      // Re-read before writing so a stale tab cannot overwrite a newer override from another window.
      let freshSnapshot: AgentSettingsSnapshot | null | undefined;
      try {
        freshSnapshot = await boundedRead(
          routeTimeoutMs > 0 ? routeRemaining() : Math.min(actTimeoutMs, 5_000),
        );
      } catch (caught) {
        if (caught instanceof RunCancelledError || deps.signal.aborted) {
          return { ok: false, cancelled: true };
        }
        return fail("route", errorMessage(caught, "Could not read current gateway setting."));
      }
      if (deps.signal.aborted) return { ok: false, cancelled: true };
      if (freshSnapshot) snapshot = freshSnapshot;

      const freshGateway = readGatewayState(snapshot);
      const freshOverride = canonicalOverride(freshGateway.override);
      if (freshOverride !== drawnOverride) {
        return fail(
          "route",
          "Gateway override changed in another window. Review the current setting and try again.",
        );
      }

      if (isRouteVerified(snapshot, config.instanceId, targetGateway)) {
        updateStep("route", "receipt", gatewayHost(targetGateway));
        continue;
      }

      const previousOverride = freshGateway.override;
      const needsWrite =
        canonicalGatewayUrl(freshGateway.configured) !== targetGateway ||
        freshGateway.override === "direct";
      let wroteGateway: string | null = null;

      const rollbackGatewayIfUnchanged = async () => {
        if (wroteGateway === null) return;
        const rollbackLimit = Math.min(5_000, actTimeoutMs);
        const rollbackSignal = new AbortController().signal;
        try {
          const latest = await runBounded(rollbackLimit, rollbackSignal, (sig) => deps.read(sig));
          const currentOverride = latest
            ? canonicalOverride(readGatewayState(latest).override)
            : null;
          if (currentOverride === wroteGateway) {
            const restored = await runBounded(rollbackLimit, rollbackSignal, (sig) =>
              deps.act(
                {
                  kind: "field",
                  path: ["inferenceGateway"],
                  value: previousOverride,
                },
                sig,
              ),
            );
            snapshot = restored;
          }
        } catch {
          // Best-effort rollback so the original failure or cancel is not masked.
        }
      };

      if (needsWrite) {
        wroteGateway = targetGateway;
        try {
          snapshot = await boundedAct(
            {
              kind: "field",
              path: ["inferenceGateway"],
              value: targetGateway,
            },
            routeTimeoutMs > 0 ? routeRemaining() : actTimeoutMs,
          );
        } catch (caught) {
          if (caught instanceof RunCancelledError || deps.signal.aborted) {
            await rollbackGatewayIfUnchanged();
            return { ok: false, cancelled: true };
          }
          if (caught instanceof RunTimeoutError) {
            await rollbackGatewayIfUnchanged();
            return fail("route", "Timed out waiting for host.");
          }
          wroteGateway = null;
          return fail(
            "route",
            errorMessage(caught, "Gateway URL was refused. Use a valid https:// address."),
          );
        }
      }

      const waited = await pollUntil(
        Math.max(0, routeDeadline - Date.now()),
        (snap) => {
          const current = findProvider(snap, config.instanceId);
          if (!current) return { wait: "restarting engine…" };
          if (isRouteVerified(snap, config.instanceId, targetGateway)) return "done";
          if (
            current.inference?.gateway &&
            canonicalGatewayUrl(current.inference.gateway) === targetGateway &&
            !current.inference.pending
          ) {
            return { wait: "checking gateway…" };
          }
          return { wait: "applying route…" };
        },
        "route",
      );
      if ("cancelled" in waited) {
        await rollbackGatewayIfUnchanged();
        return { ok: false, cancelled: true };
      }
      if (!waited.ok) {
        const current = findProvider(snapshot, config.instanceId);
        const reading = snapshot.gatewayModels;
        const routeFailedReason =
          current?.inference?.gateway &&
          canonicalGatewayUrl(current.inference.gateway) === targetGateway &&
          !current.inference.pending
            ? reading &&
              canonicalGatewayUrl(reading.gateway) === targetGateway &&
              reading.models.length === 0
              ? "The gateway returned no models."
              : (current.inference.modelUnavailableReason ??
                "The gateway did not answer the model-list request.")
            : waited.reason;
        await rollbackGatewayIfUnchanged();
        return fail("route", routeFailedReason);
      }
      updateStep("route", "receipt", gatewayHost(targetGateway));
      continue;
    }

    if (step.id === "install") {
      let provider = findProvider(snapshot, config.instanceId);
      if (!provider) {
        return fail("install", "Engine is not available on this host.");
      }
      if (provider.enabled && provider.installed === true) {
        updateStep("install", "receipt", installFact(provider));
        continue;
      }

      updateStep("install", "busy", installFact(provider) ?? "starting…");
      const installDeadline = Date.now() + installTimeoutMs;
      const installRemaining = () => Math.max(1, installDeadline - Date.now());
      if (!provider.enabled) {
        try {
          snapshot = await boundedAct(
            {
              kind: "enable-provider",
              instanceId: config.instanceId,
              enabled: true,
            },
            Math.min(actTimeoutMs, installRemaining()),
          );
          provider = findProvider(snapshot, config.instanceId);
        } catch (caught) {
          if (caught instanceof RunCancelledError || deps.signal.aborted) {
            return { ok: false, cancelled: true };
          }
          return fail("install", errorMessage(caught, "Could not enable engine."));
        }
      }

      if (provider && provider.installed !== true) {
        let startedByThisRun = false;
        if (!isProviderInstalling(provider)) {
          if (!provider.canInstall) {
            return fail(
              "install",
              `${provider.displayName} cannot be installed automatically here.`,
            );
          }
          try {
            snapshot = await boundedAct(
              { kind: "install", instanceId: config.instanceId },
              Math.min(actTimeoutMs, installRemaining()),
            );
            provider = findProvider(snapshot, config.instanceId);
            startedByThisRun = true;
          } catch (caught) {
            if (caught instanceof RunCancelledError || deps.signal.aborted) {
              return { ok: false, cancelled: true };
            }
            return fail("install", errorMessage(caught, "Could not start installation."));
          }
        }
        if (provider && isProviderInstalling(provider)) {
          deps.onHostWork?.({
            kind: "install",
            instanceId: provider.id,
            engineName: provider.displayName,
            operationId: provider.installation?.operationId ?? undefined,
            startedByThisRun,
          });
        }

        const waited = await pollUntil(
          Math.max(0, installDeadline - Date.now()),
          (snap) => {
            const current = findProvider(snap, config.instanceId);
            if (!current) return { wait: "waiting for host…" };
            if (current.installed === true) return "done";
            const phase = current.installation?.phase;
            if (phase === "failed") {
              return { fail: current.installation?.message ?? "Installation failed." };
            }
            if (phase === "cancelled") {
              return { fail: current.installation?.message ?? "Installation cancelled." };
            }
            if (phase === "succeeded") return "done";
            if (isProviderInstalling(current)) {
              deps.onHostWork?.({
                kind: "install",
                instanceId: current.id,
                engineName: current.displayName,
                operationId: current.installation?.operationId ?? undefined,
                startedByThisRun,
              });
            }
            return { wait: installFact(current) ?? "installing…" };
          },
          "install",
        );
        if ("cancelled" in waited) return { ok: false, cancelled: true };
        deps.onHostWork?.(null);
        if (!waited.ok) return fail("install", waited.reason);

        // Ensure provider status reflects the newly installed binary.
        provider = findProvider(snapshot, config.instanceId);
        if (provider && provider.installed !== true) {
          try {
            snapshot = await boundedAct(
              {
                kind: "refresh-provider",
                instanceId: config.instanceId,
              },
              Math.min(actTimeoutMs, installRemaining()),
            );
            provider = findProvider(snapshot, config.instanceId);
          } catch (caught) {
            if (caught instanceof RunCancelledError || deps.signal.aborted) {
              return { ok: false, cancelled: true };
            }
            // Fall through to installed check below.
          }
        }
        if (provider?.installed !== true) {
          return fail("install", "Runtime was not detected after installation.");
        }
      }
      updateStep("install", "receipt", installFact(provider));
      continue;
    }

    if (step.id === "tools") {
      const provider = findProvider(snapshot, config.instanceId);
      if (!provider?.inference?.gateway) {
        return fail("tools", "No gateway route applied.");
      }
      updateStep("tools", "receipt", "configured");
      continue;
    }

    if (step.id === "credential") {
      let provider = findProvider(snapshot, config.instanceId);
      if (!provider) return fail("credential", "Engine is not available on this host.");

      if (config.path === "personal-key") {
        const trimmed = config.apiKey.trim();
        const alreadySaved = hasSavedApiKey(provider);
        if (!trimmed && alreadySaved) {
          updateStep("credential", "receipt", savedKeyFact(provider));
          continue;
        }
        if (!trimmed) {
          return fail("credential", "Enter an API key.");
        }
        if (alreadySaved && !config.allowReplaceKey) {
          return fail(
            "credential",
            "An API key is already saved. Choose Replace key to overwrite it.",
          );
        }
        const keyName = apiKeyVarName(provider);
        updateStep("credential", "busy", "saving key…");
        const keyDeadline = Date.now() + routeTimeoutMs;
        try {
          snapshot = await boundedAct(
            {
              kind: "set-environment",
              instanceId: config.instanceId,
              name: keyName,
              value: trimmed,
              secret: true,
            },
            Math.min(actTimeoutMs, Math.max(1, keyDeadline - Date.now())),
          );
        } catch (caught) {
          if (caught instanceof RunCancelledError || deps.signal.aborted) {
            return { ok: false, cancelled: true };
          }
          return fail("credential", errorMessage(caught, "Could not save API key.", trimmed));
        } finally {
          deps.onKeyWriteSettled?.();
        }
        const waited = await pollUntil(
          Math.max(0, keyDeadline - Date.now()),
          (snap) => {
            const current = findProvider(snap, config.instanceId);
            if (!current) return { wait: "applying key…" };
            if (hasSavedApiKey(current) && !current.inference?.pending) {
              return "done";
            }
            return { wait: "applying key…" };
          },
          "credential",
        );
        if ("cancelled" in waited) return { ok: false, cancelled: true };
        if (!waited.ok) return fail("credential", waited.reason);
        provider = findProvider(snapshot, config.instanceId);
        updateStep("credential", "receipt", savedKeyFact(provider));
        continue;
      }

      // Subscription path: real sign-in flow.
      if (provider.signedIn || provider.inference?.credential === "subscription") {
        updateStep("credential", "receipt", provider.account ?? "signed in");
        continue;
      }
      updateStep("credential", "busy", "starting sign-in…");
      const signInDeadline = Date.now() + signInTimeoutMs;
      if (!isProviderSigningIn(provider)) {
        if (!provider.canSignIn) {
          return fail("credential", "Sign-in is not available for this engine.");
        }
        try {
          snapshot = await boundedAct(
            { kind: "sign-in", instanceId: config.instanceId },
            Math.min(actTimeoutMs, Math.max(1, signInDeadline - Date.now())),
          );
          provider = findProvider(snapshot, config.instanceId);
        } catch (caught) {
          if (caught instanceof RunCancelledError || deps.signal.aborted) {
            return { ok: false, cancelled: true };
          }
          return fail("credential", errorMessage(caught, "Could not start sign-in."));
        }
      }
      if (provider && isProviderSigningIn(provider)) {
        deps.onHostWork?.({
          kind: "sign-in",
          instanceId: provider.id,
          engineName: provider.displayName,
        });
      }
      const waited = await pollUntil(
        Math.max(0, signInDeadline - Date.now()),
        (snap) => {
          const current = findProvider(snap, config.instanceId);
          if (!current) return { wait: "waiting for sign-in…" };
          if (current.signedIn || current.inference?.credential === "subscription") return "done";
          const phase = current.signIn?.phase;
          if (phase === "failed") {
            return { fail: current.signIn?.message ?? "Sign-in failed." };
          }
          if (phase === "cancelled") {
            return { fail: current.signIn?.message ?? "Sign-in cancelled." };
          }
          if (phase === "succeeded") return "done";
          if (isProviderSigningIn(current)) {
            deps.onHostWork?.({
              kind: "sign-in",
              instanceId: current.id,
              engineName: current.displayName,
            });
          }
          return { wait: current.signIn?.message ?? "finish sign-in below" };
        },
        "credential",
      );
      if ("cancelled" in waited) return { ok: false, cancelled: true };
      deps.onHostWork?.(null);
      if (!waited.ok) return fail("credential", waited.reason);
      provider = findProvider(snapshot, config.instanceId);
      updateStep("credential", "receipt", provider?.account ?? "signed in");
      continue;
    }

    if (step.id === "check") {
      updateStep("check", "busy", "checking models…");
      const checkDeadline = Date.now() + checkTimeoutMs;
      try {
        snapshot = await boundedAct(
          { kind: "refresh-provider", instanceId: config.instanceId },
          checkTimeoutMs > 0
            ? Math.min(actTimeoutMs, Math.max(1, checkDeadline - Date.now()))
            : actTimeoutMs,
        );
      } catch (caught) {
        if (caught instanceof RunCancelledError || deps.signal.aborted) {
          return { ok: false, cancelled: true };
        }
        return fail("check", errorMessage(caught, "Could not refresh engine status."));
      }

      const waited = await pollUntil(
        Math.max(0, checkDeadline - Date.now()),
        (snap, models) => {
          const current = findProvider(snap, config.instanceId);
          if (!current) return { wait: "waiting for engine…" };
          if (current.inference?.pending || current.status === "Checking status") {
            return { wait: "applying…" };
          }
          if (isProviderReady(current, models)) return "done";
          if (current.inference?.modelUnavailableReason) {
            if (isTransientModelUnavailableReason(current.inference.modelUnavailableReason)) {
              return { wait: "retrying model list…" };
            }
            return { fail: current.inference.modelUnavailableReason };
          }
          if (current.installed !== true) {
            return { fail: `${current.displayName} is not installed.` };
          }
          if (current.inference?.credential === "none") {
            return { fail: "No credential configured." };
          }
          // Host reconciles gateway customModels on a 2 s cadence; wait briefly for agent-models.
          if (
            models !== undefined &&
            !models.some((m) => m.instanceId === current.id && m.enabled)
          ) {
            return { wait: "waiting for models…" };
          }
          return { fail: readinessFailureReason(current, models) };
        },
        "check",
      );
      if ("cancelled" in waited) return { ok: false, cancelled: true };
      if (!waited.ok) {
        const provider = findProvider(snapshot, config.instanceId);
        const reason =
          waited.reason === "Timed out waiting for host."
            ? readinessFailureReason(provider, deps.readModels())
            : waited.reason;
        return fail("check", reason);
      }
      updateStep("check", "receipt", "ready");
    }
  }

  return { ok: true };
}
