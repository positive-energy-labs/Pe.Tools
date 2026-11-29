import type {
  AgentSettingsAct,
  AgentSettingsSnapshot,
  ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import {
  gatewayHost,
  isProviderInstalling,
  isProviderReady,
  isProviderSigningIn,
  readGatewayState,
  visibleProviders,
  type OfferedModel,
} from "./provider-model";

export type SetupPath = "gateway" | "subscription" | "personal-key";
export type SetupStepId = "route" | "install" | "credential" | "tools" | "check";
export type SetupStepState = "queued" | "busy" | "receipt" | "error";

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
};

export type SetupRunOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly failedStep: SetupStepId; readonly reason: string }
  | { readonly ok: false; readonly cancelled: true };

export type SetupRunnerDeps = {
  readonly act: (act: AgentSettingsAct) => Promise<AgentSettingsSnapshot>;
  readonly read: () => Promise<AgentSettingsSnapshot | null | undefined>;
  readonly readModels: () => readonly OfferedModel[] | undefined;
  readonly onSteps: (steps: readonly SetupStepStatus[]) => void;
  readonly signal: AbortSignal;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly pollIntervalMs?: number;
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

function normalizeUrlInput(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function installFact(provider: ProviderReading | undefined): string | null {
  if (!provider) return null;
  if (provider.installed) return provider.version ? `v${provider.version}` : "installed";
  if (isProviderInstalling(provider)) {
    const inst = provider.installation!;
    if (inst.phase === "downloading" && inst.totalBytes && inst.totalBytes > 0) {
      const pct = Math.min(100, Math.round((inst.downloadedBytes / inst.totalBytes) * 100));
      return `downloading ${pct}%`;
    }
    return inst.message ?? inst.phase;
  }
  return "not installed";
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
    return provider.inference?.credential === "personal-key" ? "saved" : null;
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
  const targetGateway = normalizeUrlInput(config.gatewayUrl || gateway.configured);
  const installed = Boolean(provider?.enabled && provider.installed === true);
  const ready = Boolean(provider && isProviderReady(provider, models));

  if (config.path === "gateway") {
    const appliedMatch = Boolean(
      targetGateway &&
      provider?.inference?.gateway &&
      normalizeUrlInput(provider.inference.gateway) === targetGateway &&
      !provider.inference.pending,
    );
    const hasTools = Boolean(provider?.inference?.gateway);
    return [
      {
        id: "route",
        label: "set route",
        state: appliedMatch ? "receipt" : "queued",
        fact: targetGateway ? gatewayHost(targetGateway) : null,
      },
      {
        id: "install",
        label: `install ${name}`,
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
        fact: "on by default",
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
      : Boolean(!config.apiKey.trim() && provider?.inference?.credential === "personal-key");

  return [
    {
      id: "install",
      label: `install ${name}`,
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

function errorMessage(caught: unknown, fallback: string): string {
  if (caught instanceof Error && caught.message.trim()) return caught.message;
  return fallback;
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
      const next = await deps.read();
      if (deps.signal.aborted) return { cancelled: true };
      if (next) snapshot = next;
      const verdict = check(snapshot, deps.readModels());
      if (verdict === "done") return { ok: true };
      if ("fail" in verdict) return { ok: false, reason: verdict.fail };
      if (verdict.wait !== null) updateStep(stepId, "busy", verdict.wait);
      if (Date.now() >= deadline) return { ok: false, reason: "Timed out waiting for host." };
      await sleep(pollMs, deps.signal);
    }
    return { cancelled: true };
  };

  const gateway = readGatewayState(snapshot);
  const targetGateway = normalizeUrlInput(config.gatewayUrl || gateway.configured);

  for (const step of steps) {
    if (deps.signal.aborted) return { ok: false, cancelled: true };

    if (step.id === "route") {
      if (!targetGateway) {
        return fail("route", "Enter a gateway URL.");
      }
      const provider = findProvider(snapshot, config.instanceId);
      const alreadyApplied =
        provider?.inference?.gateway &&
        normalizeUrlInput(provider.inference.gateway) === targetGateway &&
        !provider.inference.pending;
      if (alreadyApplied) {
        updateStep("route", "receipt", gatewayHost(targetGateway));
        continue;
      }

      updateStep("route", "busy", gatewayHost(targetGateway));
      const needsWrite =
        normalizeUrlInput(gateway.configured) !== targetGateway || gateway.override === "direct";
      if (needsWrite) {
        try {
          snapshot = await deps.act({
            kind: "field",
            path: ["inferenceGateway"],
            value: targetGateway,
          });
        } catch (caught) {
          return fail(
            "route",
            errorMessage(caught, "Gateway URL was refused. Use a valid https:// address."),
          );
        }
      }

      const waited = await pollUntil(
        routeTimeoutMs,
        (snap) => {
          const current = findProvider(snap, config.instanceId);
          if (!current) return { wait: "restarting engine…" };
          if (
            current.inference?.gateway &&
            normalizeUrlInput(current.inference.gateway) === targetGateway &&
            !current.inference.pending
          ) {
            return "done";
          }
          return { wait: "applying route…" };
        },
        "route",
      );
      if ("cancelled" in waited) return { ok: false, cancelled: true };
      if (!waited.ok) return fail("route", waited.reason);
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
      if (!provider.enabled) {
        try {
          snapshot = await deps.act({
            kind: "enable-provider",
            instanceId: config.instanceId,
            enabled: true,
          });
          provider = findProvider(snapshot, config.instanceId);
        } catch (caught) {
          return fail("install", errorMessage(caught, "Could not enable engine."));
        }
      }

      if (provider && provider.installed !== true) {
        if (!isProviderInstalling(provider)) {
          if (!provider.canInstall) {
            return fail(
              "install",
              `${provider.displayName} cannot be installed automatically here.`,
            );
          }
          try {
            snapshot = await deps.act({ kind: "install", instanceId: config.instanceId });
          } catch (caught) {
            return fail("install", errorMessage(caught, "Could not start installation."));
          }
        }

        const waited = await pollUntil(
          installTimeoutMs,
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
            return { wait: installFact(current) ?? "installing…" };
          },
          "install",
        );
        if ("cancelled" in waited) return { ok: false, cancelled: true };
        if (!waited.ok) return fail("install", waited.reason);

        // Ensure provider status reflects the newly installed binary.
        provider = findProvider(snapshot, config.instanceId);
        if (provider && provider.installed !== true) {
          try {
            snapshot = await deps.act({
              kind: "refresh-provider",
              instanceId: config.instanceId,
            });
            provider = findProvider(snapshot, config.instanceId);
          } catch {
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
      updateStep("tools", "receipt", "on by default");
      continue;
    }

    if (step.id === "credential") {
      let provider = findProvider(snapshot, config.instanceId);
      if (!provider) return fail("credential", "Engine is not available on this host.");

      if (config.path === "personal-key") {
        const trimmed = config.apiKey.trim();
        if (!trimmed && provider.inference?.credential === "personal-key") {
          updateStep("credential", "receipt", "saved");
          continue;
        }
        if (!trimmed) {
          return fail("credential", "Enter an API key.");
        }
        const keyName = provider.mark === "codex" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
        updateStep("credential", "busy", "saving key…");
        try {
          snapshot = await deps.act({
            kind: "set-environment",
            instanceId: config.instanceId,
            name: keyName,
            value: trimmed,
            secret: true,
          });
        } catch (caught) {
          return fail("credential", errorMessage(caught, "Could not save API key."));
        }
        const waited = await pollUntil(
          routeTimeoutMs,
          (snap) => {
            const current = findProvider(snap, config.instanceId);
            if (!current) return { wait: "applying key…" };
            if (current.inference?.credential === "personal-key" && !current.inference.pending) {
              return "done";
            }
            return { wait: "applying key…" };
          },
          "credential",
        );
        if ("cancelled" in waited) return { ok: false, cancelled: true };
        if (!waited.ok) return fail("credential", waited.reason);
        updateStep("credential", "receipt", "saved");
        continue;
      }

      // Subscription path: real sign-in flow.
      if (provider.signedIn || provider.inference?.credential === "subscription") {
        updateStep("credential", "receipt", provider.account ?? "signed in");
        continue;
      }
      updateStep("credential", "busy", "starting sign-in…");
      if (!isProviderSigningIn(provider)) {
        if (!provider.canSignIn) {
          return fail("credential", "Sign-in is not available for this engine.");
        }
        try {
          snapshot = await deps.act({ kind: "sign-in", instanceId: config.instanceId });
        } catch (caught) {
          return fail("credential", errorMessage(caught, "Could not start sign-in."));
        }
      }
      const waited = await pollUntil(
        signInTimeoutMs,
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
          return { wait: current.signIn?.message ?? "finish sign-in below" };
        },
        "credential",
      );
      if ("cancelled" in waited) return { ok: false, cancelled: true };
      if (!waited.ok) return fail("credential", waited.reason);
      provider = findProvider(snapshot, config.instanceId);
      updateStep("credential", "receipt", provider?.account ?? "signed in");
      continue;
    }

    if (step.id === "check") {
      updateStep("check", "busy", "checking models…");
      try {
        snapshot = await deps.act({ kind: "refresh-provider", instanceId: config.instanceId });
      } catch (caught) {
        return fail("check", errorMessage(caught, "Could not refresh engine status."));
      }

      const waited = await pollUntil(
        checkTimeoutMs,
        (snap, models) => {
          const current = findProvider(snap, config.instanceId);
          if (!current) return { wait: "waiting for engine…" };
          if (current.inference?.pending || current.status === "Checking status") {
            return { wait: "applying…" };
          }
          if (isProviderReady(current, models)) return "done";
          if (current.inference?.modelUnavailableReason) {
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
