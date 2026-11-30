import type { AgentSettingsSnapshot, ProviderReading } from "@pe/agent-contracts/agent-settings";
import type { Lane, LaneAct } from "@pe/agent-contracts/pea-session";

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

export function laneForProvider(provider: ProviderReading | undefined, lanes?: readonly Lane[]) {
  return (
    (provider?.inference && lanes?.find(({ engine }) => engine === provider.mark)) || undefined
  );
}

export function laneBadge(lane: Lane | undefined): ProviderStateBadge {
  switch (lane?.state.is) {
    case "ready":
      return { text: "ready", tone: "done" };
    case "off":
      return { text: "disabled" };
    case "needs":
      return { text: needsBadge[lane.state.act], tone: "caution" };
    default:
      return { text: "checking" };
  }
}

const needsBadge: Record<LaneAct, string> = {
  install: "not installed",
  "sign-in": "sign-in needed",
  "add-key": "key needed",
  "fix-gateway": "check gateway",
  "retry-gateway": "check gateway",
  none: "unavailable",
};

export const laneActLabel: Record<Exclude<LaneAct, "none">, string> = {
  install: "Install engine",
  "sign-in": "Sign in",
  "add-key": "Add API key",
  "fix-gateway": "Fix gateway",
  "retry-gateway": "Retry gateway",
};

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

export function providersHeaderState(
  lanes: readonly Lane[] | undefined,
  options: { remote: boolean; error: boolean },
): ProviderStateBadge {
  if (!options.remote) return { text: "fixture" };
  if (!lanes)
    return options.error ? { text: "unavailable", tone: "caution" } : { text: "checking…" };
  const enabled = lanes.filter(({ state }) => state.is !== "off");
  const ready = enabled.filter(({ state }) => state.is === "ready").length;
  if (ready > 0)
    return ready === enabled.length
      ? { text: `${ready} ready`, tone: "done" }
      : { text: `${ready}/${enabled.length} ready` };
  if (!enabled.length) return { text: "all disabled", tone: "caution" };
  return laneBadge(enabled.find(({ state }) => state.is === "needs"));
}
