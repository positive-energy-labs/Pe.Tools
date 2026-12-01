import type { AgentSettingsSnapshot, ProviderReading } from "@pe/agent-contracts/agent-settings";
import { laneNeedAct, type Lane, type LaneAct } from "@pe/agent-contracts/pea-session";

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

function gatewayHost(url: string): string {
  return URL.parse(url)?.hostname ?? url;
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

export function laneBadge(lane: Lane | undefined): ProviderStateBadge {
  switch (lane?.state.is) {
    case "ready":
      return { text: "ready", tone: "done" };
    case "off":
      return { text: "disabled" };
    case "needs":
      return { text: needsBadge[laneNeedAct(lane.state.why, lane.pays)], tone: "caution" };
    default:
      return { text: "checking" };
  }
}

const needsBadge: Record<LaneAct, string> = {
  install: "not installed",
  "sign-in": "sign-in needed",
  "add-key": "key needed",
  "fix-gateway": "check gateway",
  "check-again": "check needed",
};

export const laneActLabel: Record<LaneAct, string> = {
  install: "Install engine",
  "sign-in": "Sign in",
  "add-key": "Add API key",
  "fix-gateway": "Fix gateway",
  "check-again": "Check again",
};

/** True while an async host operation is in flight and Settings/Setup needs live progress reads. */
export function needsAgentSettingsPolling(
  snapshot: AgentSettingsSnapshot | null | undefined,
  error: boolean,
  checkingEngines = false,
): boolean {
  if (error || checkingEngines || !snapshot || !snapshot.providers) return true;
  return snapshot.providers.some(
    (provider) =>
      isProviderInstalling(provider) ||
      isProviderSigningIn(provider) ||
      isProviderUpdating(provider),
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
