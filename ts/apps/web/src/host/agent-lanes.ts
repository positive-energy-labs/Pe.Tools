import { Schema } from "effect";
import { Lanes } from "@pe/agent-contracts/pea-session";
import { useEnvironmentReading } from "./environment-state";
import { mapReading } from "./resource-state";

export const LANES_REQUEST = { kind: "agent-lanes" } as const;
const decode = Schema.decodeUnknownOption(Lanes, { onExcessProperty: "error" });

export function useLaneReading(remote = true) {
  const { reading } = useEnvironmentReading(remote ? LANES_REQUEST : null);
  return mapReading(reading, (value) => {
    const decoded = decode(value);
    return decoded._tag === "Some" ? decoded.value : undefined;
  });
}

export function useLanes(remote: boolean) {
  const reading = useLaneReading(remote);
  return reading.state === "ready" ? reading.observation?.lanes : undefined;
}
