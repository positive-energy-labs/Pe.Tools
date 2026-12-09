import { Schema } from "effect";
import {
  Lanes,
  laneNeedAct,
  type Lane,
  type LaneNeed,
  type SessionLane,
} from "@pe/agent-contracts/pea-session";
import { useEnvironmentReading } from "./environment-state";
import { mapReading } from "#/work/host-reading";

export const LANES_REQUEST = { kind: "agent-lanes" } as const;
const decode = Schema.decodeUnknownOption(Lanes, { onExcessProperty: "error" });
export const engineName = (lane: Pick<Lane, "engine">) =>
  lane.engine === "codex" ? "Codex" : "Claude";
const gatewayName = (lane: Lane) => (lane.via.kind === "gateway" ? lane.via.name : "The gateway");
const firmPays = (lane: Pick<Lane, "pays">) =>
  lane.pays === "firm-key" || lane.pays === "gateway-key";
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
  "saved-secret-unreadable": () => "Pea could not read this machine's saved secret.",
  "saved-key-unreadable": () => "Pea could not read your saved API key.",
  "key-missing": (lane) =>
    firmPays(lane) ? "Your firm must add its API key." : "Add your API key.",
  "firm-key-unreadable": () => "The firm key file could not be read.",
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
  "did-not-start": (lane) => `${laneTitle(lane)} did not start.`,
  "could-not-check": (lane) => `Pea could not check ${engineName(lane)}.`,
  unavailable: (lane) => `${engineName(lane)} is unavailable.`,
} satisfies Record<LaneNeed, (lane: Lane) => string>;

/** Causes only the firm can clear when the firm pays (its key, or the key its gateway holds). */
const firmCauses: ReadonlySet<LaneNeed> = new Set([
  "key-missing",
  "key-refused",
  "out-of-credit",
  "quota-exhausted",
  "gateway-no-model",
]);

export function laneNeed(lane: Lane | undefined) {
  if (lane?.state.is !== "needs") return undefined;
  const { why } = lane.state;
  const firm = firmPays(lane) && firmCauses.has(why);
  return { why, act: laneNeedAct(why, lane.pays), detail: needCopy[why](lane), firm };
}

/** Why a started chat can no longer answer: its setup is gone, or it predates setups. */
export function endedChatSentence(lane: SessionLane) {
  if (lane.kind === "retired" && (lane.pays === "firm-key" || lane.via.kind === "gateway"))
    return "This chat's setup is no longer available. Choose a setup for a new chat.";
  if (lane.kind === "live" || lane.kind === "retired")
    return `This chat started on ${laneTitle(lane)}, which is no longer set up. Start a new chat to continue.`;
  if (lane.kind === "legacy")
    return `This chat used an earlier ${engineName(lane)} setup. Start a new chat to continue.`;
  return "This chat can no longer continue. Start a new chat.";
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
      return "Switched off in Settings.";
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
