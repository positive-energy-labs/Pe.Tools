import type { AgentSettingsSnapshot, ProviderReading } from "@pe/agent-contracts/agent-settings";
import type { AgentModels } from "@pe/agent-contracts/pea-session";

export type OfferedModel = AgentModels["models"][number];

export type GatewayState = {
  /** Machine-level override in `agent-inference.json` (`""` inherits firm, `"direct"` bypasses). */
  readonly override: string;
  /** Firm default from the firm settings file, or `""` when none is set. */
  readonly firm: string;
  /** Effective configured gateway URL, or `""` when direct / unset. */
  readonly configured: string;
  /** Gateway URL currently applied on a running Pe-managed engine, or `""`. */
  readonly applied: string;
  /** Hostname of `configured || applied`, or `null`. */
  readonly host: string | null;
  readonly source: "override" | "firm" | "direct" | "none";
};

export type ProviderStateBadge = {
  readonly text: string;
  readonly tone?: "done" | "caution";
};

const EXAMPLE_GATEWAY_PLACEHOLDER = "https://aperture.example.ts.net";
const BUILTIN_CLAUDE_ID = "claudeAgent";
const MANAGED_CLAUDE_ID = "pea-claude";

export function gatewayHost(url: string): string {
  return URL.parse(url)?.hostname ?? url;
}

/**
 * Canonical gateway URL matching host `production.ts` normalization: lowercased host,
 * default port removed, trailing slashes stripped, no credentials/query/hash.
 */
export function canonicalGatewayUrl(raw: string): string | null {
  const url = URL.parse(raw.trim());
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    return null;
  }
  return url.href.replace(/\/+$/, "");
}

/**
 * Strict gateway address validation for Pea setup input: requires a full `https://` address
 * with a multi-label hostname, rejecting `"direct"`, `http://`, and half-typed hostnames.
 */
export function parseSetupGatewayUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "direct") return null;
  const canonical = canonicalGatewayUrl(trimmed);
  if (!canonical) return null;
  const url = URL.parse(canonical);
  if (!url || url.protocol !== "https:") return null;
  const labels = url.hostname.split(".");
  if (
    labels.length < 2 ||
    labels.some((label) => !label || label.startsWith("-") || label.endsWith("-"))
  ) {
    return null;
  }
  return canonical;
}

export function readGatewayState(snapshot: AgentSettingsSnapshot): GatewayState {
  const rawOverride = snapshot.values.inferenceGateway;
  const override = typeof rawOverride === "string" ? rawOverride.trim() : "";
  const field = snapshot.spec.general.find((entry) => entry.path[0] === "inferenceGateway");
  const placeholder = field?.placeholder?.trim() ?? "";
  const firm = placeholder && placeholder !== EXAMPLE_GATEWAY_PLACEHOLDER ? placeholder : "";
  const applied =
    snapshot.providers?.find((provider) => provider.inference?.gateway)?.inference?.gateway ?? "";
  const configured = override === "direct" ? "" : override || firm;
  const source: GatewayState["source"] =
    override === "direct" ? "direct" : override ? "override" : firm ? "firm" : "none";
  const effective = configured || applied;
  return {
    override,
    firm,
    configured,
    applied,
    host: effective ? gatewayHost(effective) : null,
    source,
  };
}

export function isProviderInstalling(provider: ProviderReading): boolean {
  const phase = provider.installation?.phase;
  return phase === "downloading" || phase === "extracting" || phase === "verifying";
}

export function isProviderSigningIn(provider: ProviderReading): boolean {
  const phase = provider.signIn?.phase;
  return Boolean(
    provider.signIn?.flowId &&
    (phase === "starting" || phase === "waiting" || phase === "verifying"),
  );
}

export function isProviderUpdating(provider: ProviderReading): boolean {
  return provider.updateStatus === "queued" || provider.updateStatus === "running";
}

/**
 * Providers shown in the picker and counted in readiness.
 * The host forces the built-in `claudeAgent` off whenever `pea-claude` is present and refuses to
 * enable it, so hiding that disabled duplicate leaves one Claude row.
 */
export function visibleProviders(snapshot: AgentSettingsSnapshot): readonly ProviderReading[] {
  const providers = snapshot.providers ?? [];
  const hasManagedClaude = providers.some((provider) => provider.id === MANAGED_CLAUDE_ID);
  if (!hasManagedClaude) return providers;
  return providers.filter((provider) => !(provider.id === BUILTIN_CLAUDE_ID && !provider.enabled));
}

export type OfferedModelsState = "checking" | "ready" | "stale" | "failed";
export type PeaReadiness = "checking" | "ready" | "setup";

function hasRunnableCredential(provider: ProviderReading): boolean {
  if (provider.inference) {
    return (
      provider.inference.credential !== "none" &&
      !provider.inference.pending &&
      !provider.inference.modelUnavailableReason
    );
  }
  // Never guess an unmanaged instance's sign-in from status text; an enabled offered model is enough.
  return true;
}

function hasOfferedModel(provider: ProviderReading, models?: readonly OfferedModel[]): boolean {
  if (models === undefined) return false;
  return models.some((row) => row.instanceId === provider.id && row.enabled);
}

/**
 * Exact readiness test for one engine: enabled, installed, a runnable credential (for managed
 * instances), and an offered enabled model in the current catalog.
 */
export function isProviderReady(
  provider: ProviderReading,
  models?: readonly OfferedModel[],
): boolean {
  return (
    provider.enabled &&
    provider.installed === true &&
    hasRunnableCredential(provider) &&
    hasOfferedModel(provider, models)
  );
}

export function canAnyEngineAnswer(
  snapshot: AgentSettingsSnapshot,
  models?: readonly OfferedModel[],
): boolean {
  return visibleProviders(snapshot).some((provider) => isProviderReady(provider, models));
}

/**
 * Three-state readiness for Chat's composer slot:
 * - "checking": initial settings or model catalog has not settled yet (hold composer's place).
 * - "ready": at least one enabled, installed engine has a runnable credential and an offered model.
 * - "setup": settled with no engine able to answer, or catalog read failed (never keep old models).
 */
export function peaReadiness(
  snapshot: AgentSettingsSnapshot | null | undefined,
  options: {
    readonly modelsState: OfferedModelsState;
    readonly models?: readonly OfferedModel[];
    readonly settingsError: boolean;
  },
): PeaReadiness {
  if (snapshot === undefined) {
    return options.settingsError ? "setup" : "checking";
  }
  if (snapshot === null || !snapshot.providers) {
    return options.settingsError ? "setup" : "checking";
  }
  if (options.modelsState === "checking") {
    return "checking";
  }
  if (options.modelsState === "failed") {
    return "setup";
  }
  if (canAnyEngineAnswer(snapshot, options.models)) {
    return "ready";
  }
  if (
    visibleProviders(snapshot).some(
      (provider) => provider.enabled && provider.status === "Checking status",
    )
  ) {
    return "checking";
  }
  return "setup";
}

/** True while an async host operation is in flight and Settings/Setup needs live progress reads. */
export function needsAgentSettingsPolling(
  snapshot: AgentSettingsSnapshot | null | undefined,
  error: boolean,
): boolean {
  if (error || !snapshot || !snapshot.providers) return true;
  return snapshot.providers.some(
    (provider) =>
      isProviderInstalling(provider) ||
      isProviderSigningIn(provider) ||
      isProviderUpdating(provider) ||
      provider.inference?.pending === true ||
      provider.status === "Checking status",
  );
}

export function providerStateBadge(
  provider: ProviderReading,
  models?: readonly OfferedModel[],
): ProviderStateBadge {
  if (!provider.enabled) return { text: "disabled" };
  if (isProviderInstalling(provider)) return { text: provider.installation!.phase };
  if (isProviderSigningIn(provider)) return { text: "signing in" };
  if (isProviderUpdating(provider)) return { text: "updating" };
  if (provider.status === "Checking status") return { text: "checking" };
  if (provider.installed !== true) return { text: "not installed", tone: "caution" };
  if (provider.inference?.pending) return { text: "applying" };
  if (provider.inference?.modelUnavailableReason) return { text: "no model", tone: "caution" };
  if (isProviderReady(provider, models)) return { text: "ready", tone: "done" };
  if (provider.inference?.credential === "none" || provider.status === "Sign-in required") {
    return { text: "sign-in needed", tone: "caution" };
  }
  return { text: (provider.status ?? "check required").toLowerCase(), tone: "caution" };
}

function credentialLabel(provider: ProviderReading): string {
  if (!provider.inference) return "Own environment";
  switch (provider.inference.credential) {
    case "subscription":
      return provider.mark === "codex" ? "ChatGPT subscription" : "Claude subscription";
    case "personal-key":
      return "Your API key";
    case "firm-key":
      return "Firm key";
    case "gateway-key":
      return "Gateway key";
    case "none":
      return "No credential";
  }
}

export function credentialAndRouteSummary(provider: ProviderReading): string {
  if (!provider.inference) return "Own environment";
  const cred = credentialLabel(provider);
  const route = provider.inference.gateway
    ? `via ${gatewayHost(provider.inference.gateway)}`
    : "direct";
  return `${cred}, ${route}`;
}

function gatewayKeyStatus(
  gateway: string,
  reading: AgentSettingsSnapshot["gatewayModels"],
): string {
  const target = canonicalGatewayUrl(gateway) ?? gateway;
  const matchesReading =
    reading !== undefined && (canonicalGatewayUrl(reading.gateway) ?? reading.gateway) === target;
  const modes = new Set(matchesReading ? reading.models.map((row) => row.requiresClientAuth) : []);
  const detail =
    modes.has(true) && modes.has(false)
      ? "Client credential requirements vary by model."
      : modes.has(true)
        ? "The gateway lists models that require client credentials."
        : modes.has(false)
          ? "The gateway lists models that accept requests without client credentials."
          : "Client credential requirements are unknown.";
  return `Gateway key (${gatewayHost(gateway)}). ${detail}`;
}

export function providerInferenceDetail(
  provider: ProviderReading,
  gatewayModels: AgentSettingsSnapshot["gatewayModels"],
): string {
  if (!provider.inference) return "This instance uses its own environment variables.";
  const base = provider.inference.modelUnavailableReason
    ? provider.inference.modelUnavailableReason
    : provider.mark === "claude" &&
        provider.inference.gateway &&
        provider.inference.credential === "gateway-key"
      ? gatewayKeyStatus(provider.inference.gateway, gatewayModels)
      : `${
          {
            subscription:
              provider.mark === "codex" ? "Your ChatGPT subscription" : "Your Claude subscription",
            "personal-key": "Your API key",
            "firm-key": "Firm key",
            "gateway-key": "Gateway key",
            none: "No credential configured",
          }[provider.inference.credential]
        }${
          provider.inference.gateway
            ? `, via ${gatewayHost(provider.inference.gateway)}`
            : ", direct"
        }`;
  if (!provider.inference.pending) return base;
  return `${base}${provider.inference.modelUnavailableReason ? "" : "."} Credential changes apply when runs finish.`;
}

function shortUnavailableReason(reason: string): string {
  const lower = reason.toLowerCase();
  if (lower.includes("did not answer")) return "gateway unreachable";
  if (lower.includes("without signing in")) return "sign-in needed";
  if (lower.includes("locked")) return "models locked";
  if (lower.includes("runtime is unavailable")) return "not installed";
  return "no offered model";
}

/**
 * State shown in the folded "Pea providers" accordion header in Settings:
 * how many engines can answer, or the one thing wrong when none can.
 */
export function providersHeaderState(
  snapshot: AgentSettingsSnapshot | null | undefined,
  options: {
    remote: boolean;
    error: boolean;
    models?: readonly OfferedModel[];
  },
): ProviderStateBadge {
  if (!options.remote) return { text: "fixture" };
  if (options.error && !snapshot) return { text: "unavailable", tone: "caution" };
  if (!snapshot || !snapshot.providers) return { text: "checking…" };

  const providers = visibleProviders(snapshot);
  if (providers.some(isProviderInstalling)) return { text: "installing…" };
  if (providers.some(isProviderSigningIn)) return { text: "signing in…" };
  if (providers.some(isProviderUpdating)) return { text: "updating…" };
  if (providers.some((provider) => provider.inference?.pending)) return { text: "applying route…" };

  const enabled = providers.filter((provider) => provider.enabled);
  const ready = enabled.filter((provider) => isProviderReady(provider, options.models));
  const failedInstall = enabled.find((provider) => provider.installation?.phase === "failed");
  const failedSignIn = enabled.find((provider) => provider.signIn?.phase === "failed");

  if (ready.length > 0) {
    if (failedInstall) {
      return {
        text: `${ready.length} ready · ${failedInstall.displayName} install failed`,
        tone: "caution",
      };
    }
    if (failedSignIn) {
      return {
        text: `${ready.length} ready · ${failedSignIn.displayName} sign-in failed`,
        tone: "caution",
      };
    }
    if (ready.length === enabled.length) {
      return { text: `${ready.length} ready`, tone: "done" };
    }
    return { text: `${ready.length}/${enabled.length} ready` };
  }

  if (enabled.length === 0) return { text: "all disabled", tone: "caution" };
  if (failedInstall)
    return { text: `${failedInstall.displayName} install failed`, tone: "caution" };
  if (failedSignIn) return { text: `${failedSignIn.displayName} sign-in failed`, tone: "caution" };
  if (enabled.some((provider) => provider.status === "Checking status")) {
    return { text: "checking…" };
  }
  const installed = enabled.filter((provider) => provider.installed === true);
  if (installed.length === 0) return { text: "not installed", tone: "caution" };
  const reason = installed.find((provider) => provider.inference?.modelUnavailableReason)?.inference
    ?.modelUnavailableReason;
  if (reason) return { text: shortUnavailableReason(reason), tone: "caution" };
  if (
    installed.some(
      (provider) =>
        provider.inference?.credential === "none" || provider.status === "Sign-in required",
    )
  ) {
    return { text: "sign-in needed", tone: "caution" };
  }
  return { text: "0 ready", tone: "caution" };
}
