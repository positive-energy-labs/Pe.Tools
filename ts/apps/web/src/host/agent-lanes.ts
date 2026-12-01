import { Schema } from "effect";
import { Lanes, laneNeedAct, type Lane, type LaneNeed } from "@pe/agent-contracts/pea-session";
import { useEnvironmentReading } from "./environment-state";
import { mapReading } from "./resource-state";

export const LANES_REQUEST = { kind: "agent-lanes" } as const;
const decode = Schema.decodeUnknownOption(Lanes, { onExcessProperty: "error" });
export const engineName = (lane: Pick<Lane, "engine">) =>
  lane.engine === "codex" ? "Codex" : "Claude";
const gatewayName = (lane: Lane) => (lane.via.kind === "gateway" ? lane.via.name : "The gateway");
const payerWords = {
  subscription: "Your subscription",
  "personal-key": "Your key",
  "gateway-key": "Gateway key",
  "firm-key": "Firm key",
} satisfies Record<Lane["pays"], string>;
/** What a person reads for a lane: engine and payer, and the gateway when it goes through one
 *  ("Claude · Firm key", "Codex · Your subscription through Aperture"). Never a noun for the lane. */
export const laneTitle = (lane: Pick<Lane, "engine" | "pays" | "via">) =>
  `${lane.engine === "codex" ? "Codex" : "Claude"} · ${payerWords[lane.pays]}${lane.via.kind === "gateway" ? ` through ${lane.via.name}` : ""}`;
const needCopy = {
  "not-installed": (lane) => `${engineName(lane)} is not installed.`,
  "not-signed-in": () => "Sign in to use your subscription.",
  "sign-in-refused": (lane) => `${engineName(lane)} rejected your sign-in.`,
  "subscription-unconfirmed": () => "Pea could not confirm your subscription.",
  "key-missing": (lane) =>
    lane.pays === "firm-key" ? "Your firm must add its API key." : "Add your API key.",
  "key-refused": (lane) =>
    lane.pays === "firm-key"
      ? "Your firm must check its API key."
      : lane.pays === "gateway-key"
        ? `Check the API key at ${gatewayName(lane)}.`
        : `${engineName(lane)} rejected your API key.`,
  "out-of-credit": (lane) =>
    lane.pays === "firm-key" ? "Your firm must top up its API key." : "Credit balance is too low.",
  "quota-exhausted": () => "Quota exceeded. Check your plan and billing details.",
  "gateway-unreachable": (lane) => `${gatewayName(lane)} did not answer.`,
  "gateway-no-model": (lane) => `${gatewayName(lane)} offers no usable model.`,
  "did-not-start": (lane) => `${laneTitle(lane)} did not start.`,
  unavailable: (lane) => `${engineName(lane)} is unavailable.`,
} satisfies Record<LaneNeed, (lane: Lane) => string>;

/** Causes only the firm can clear when the firm pays (its key, or the key its gateway holds). */
const firmCauses: ReadonlySet<LaneNeed> = new Set([
  "key-missing",
  "key-refused",
  "out-of-credit",
  "gateway-no-model",
]);

export function laneNeed(lane: Lane | undefined) {
  if (lane?.state.is !== "needs") return undefined;
  const { why } = lane.state;
  const firm = (lane.pays === "firm-key" || lane.pays === "gateway-key") && firmCauses.has(why);
  return { why, act: laneNeedAct(why, lane.pays), detail: needCopy[why](lane), firm };
}

export function decodeLaneReading(value: unknown): Lanes | undefined {
  const decoded = decode(value);
  return decoded._tag === "Some" ? decoded.value : undefined;
}

export function laneRefusal(lane: Lane) {
  const engine = engineName(lane);
  switch (lane.state.is) {
    case "checking":
      return `Pea is still checking ${engine}. Try again in a moment.`;
    case "off":
      return `${engine} is switched off. Turn it on in Settings.`;
    case "needs":
      return needCopy[lane.state.why](lane);
    case "ready":
      return undefined;
  }
}

export function useLaneReading(remote = true) {
  const { reading } = useEnvironmentReading(remote ? LANES_REQUEST : null);
  return mapReading(reading, decodeLaneReading);
}

export function useLanes(remote: boolean) {
  const reading = useLaneReading(remote);
  return reading.state === "ready" ? reading.observation?.lanes : undefined;
}
