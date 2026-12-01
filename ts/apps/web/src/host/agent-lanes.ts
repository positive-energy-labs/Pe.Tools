import { Schema } from "effect";
import { Lanes, type Lane } from "@pe/agent-contracts/pea-session";
import { useEnvironmentReading } from "./environment-state";
import { mapReading } from "./resource-state";

export const LANES_REQUEST = { kind: "agent-lanes" } as const;
const decode = Schema.decodeUnknownOption(Lanes, { onExcessProperty: "error" });

export function decodeLaneReading(value: unknown): Lanes | undefined {
  const decoded = decode(value);
  return decoded._tag === "Some" ? decoded.value : undefined;
}

export function laneRefusal(lane: Lane) {
  const engine = lane.engine === "codex" ? "Codex" : "Claude";
  switch (lane.state.is) {
    case "checking":
      return `Pea is still checking ${engine}. Try again in a moment.`;
    case "off":
      return `${engine} is switched off. Turn it on in Settings.`;
    case "needs":
      return lane.state.what;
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
