import { Schema } from "effect";
import { Lanes, laneNeedAct, type Lane, type LaneNeed } from "@pe/agent-contracts/pea-session";
import { useEnvironmentReading } from "./environment-state";
import { mapReading } from "./resource-state";

export const LANES_REQUEST = { kind: "agent-lanes" } as const;
const decode = Schema.decodeUnknownOption(Lanes, { onExcessProperty: "error" });
const engineName = (lane: Lane) => (lane.engine === "codex" ? "Codex" : "Claude");
const gatewayName = (lane: Lane) => (lane.via.kind === "gateway" ? lane.via.name : "The gateway");
const firmPays = (lane: Lane) => lane.pays === "firm-key" || lane.pays === "gateway-key";
const needCopy = {
  "not-installed": (lane) => `${engineName(lane)} is not installed.`,
  "not-signed-in": () => "Sign in to use your subscription.",
  "sign-in-refused": (lane) => `${engineName(lane)} rejected your sign-in.`,
  "subscription-unconfirmed": () => "Pea could not confirm your subscription.",
  "key-missing": (lane) =>
    firmPays(lane) ? "Your firm must add its API key." : "Add your API key.",
  "key-refused": (lane) =>
    lane.pays === "firm-key"
      ? "Your firm must check its API key."
      : lane.pays === "gateway-key"
        ? `Your firm must check the API key at ${gatewayName(lane)}.`
        : `${engineName(lane)} rejected your API key.`,
  "out-of-credit": (lane) =>
    lane.pays === "firm-key"
      ? "Your firm must top up its API key."
      : lane.pays === "gateway-key"
        ? `Your firm must top up the API key at ${gatewayName(lane)}.`
        : "Credit balance is too low.",
  "quota-exhausted": (lane) =>
    firmPays(lane)
      ? "Your firm's API key is over its quota."
      : "Quota exceeded. Check your plan and billing details.",
  "gateway-unreachable": (lane) => `${gatewayName(lane)} did not answer.`,
  "gateway-no-model": (lane) =>
    firmPays(lane)
      ? `${gatewayName(lane)} offers no ${engineName(lane)} model. Your firm must set one up.`
      : `${gatewayName(lane)} offers no usable model.`,
  "did-not-start": (lane) => `${lane.label} did not start.`,
  unavailable: (lane) => `${engineName(lane)} is unavailable.`,
} satisfies Record<LaneNeed, (lane: Lane) => string>;

export function laneNeed(lane: Lane | undefined) {
  if (lane?.state.is !== "needs") return undefined;
  const { why } = lane.state;
  return { why, act: laneNeedAct(why, lane.pays), detail: needCopy[why](lane) };
}

const firmCauses = new Set<LaneNeed>([
  "key-missing",
  "key-refused",
  "out-of-credit",
  "quota-exhausted",
  "gateway-no-model",
]);
/** Only the firm can fix this: the key or the gateway behind it is the firm's, not this person's. */
export const firmMustFix = (lane: Lane) =>
  lane.state.is === "needs" && firmPays(lane) && firmCauses.has(lane.state.why);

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
