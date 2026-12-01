import { Schema } from "effect";
import { Lanes, type Lane } from "@pe/agent-contracts/pea-session";
import { useEnvironmentReading } from "./environment-state";
import { mapReading } from "./resource-state";

export const LANES_REQUEST = { kind: "agent-lanes" } as const;
const decode = Schema.decodeUnknownOption(Lanes, { onExcessProperty: "error" });

export const retiredEngineDetail = "This chat can no longer continue. Start a new chat.";

export function engineDetail(detail: string, label?: string) {
  switch (detail.replaceAll("’", "'").replace(/\.$/, "")) {
    case "This chat's lane is no longer available. Start a new chat to continue":
      return retiredEngineDetail;
    case "The engine did not report this lane":
      return label ? `${label} did not start.` : "The engine did not start.";
    case "This lane is no longer offered":
      return "This engine choice is no longer available.";
    case "Could not save the default lane":
      return "Could not save the default for new chats.";
    case "The lane reading is unavailable":
      return "Engine choices are unavailable.";
    case "Add your API key to use this lane":
      return "Add your API key to use this engine choice.";
    case "Your firm must add its API key to use this lane":
      return "Your firm must add its API key to use this engine choice.";
    case "Sign in to use your subscription on this lane":
      return "Sign in to use your subscription with this engine choice.";
    case "Adds gateway choices for new chats. Leave blank to use the firm gateway as the initial preference, or enter direct to prefer a direct lane":
      return "Adds gateway choices for new chats. Leave blank to start with the firm gateway, or enter direct to prefer a direct connection.";
    default:
      return detail;
  }
}

export function decodeLaneReading(value: unknown): Lanes | undefined {
  const decoded = decode(value);
  if (decoded._tag !== "Some") return undefined;
  return {
    ...decoded.value,
    lanes: decoded.value.lanes.map((lane) =>
      lane.state.is === "needs"
        ? { ...lane, state: { ...lane.state, what: engineDetail(lane.state.what, lane.label) } }
        : lane,
    ),
  };
}

export function laneRefusal(lane: Lane) {
  const engine = lane.engine === "codex" ? "Codex" : "Claude";
  switch (lane.state.is) {
    case "checking":
      return `Pea is still checking ${engine}. Try again in a moment.`;
    case "off":
      return `${engine} is switched off. Turn it on in Settings.`;
    case "needs":
      return engineDetail(lane.state.what, lane.label);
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
