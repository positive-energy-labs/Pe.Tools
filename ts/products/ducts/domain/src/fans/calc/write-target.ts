import type { CalcSnapshot } from "../../input-snapshot.ts";
import type { DuctWriteTargetState } from "../../types.ts";
import type { Blocker } from "./types.ts";

const STOPS_WRITE: ReadonlySet<DuctWriteTargetState> = new Set([
  "missing",
  "wrong-kind",
  "read-only",
]);

export function writeTarget(
  snapshot: CalcSnapshot,
  unit: CalcSnapshot["nodes"][number],
): { blocker: Omit<Blocker, "id">; stops: boolean } | null {
  const state = snapshot.requiredEspTargets?.find((t) => t.elementId === unit.id)?.state;
  if (!state || state === "present") return null;
  const parameter = `'${snapshot.slots.requiredEsp}'`;
  const family = `family '${unit.family ?? unit.category}'`;
  const elsewhere = "choose another parameter in Settings";
  const [detail, note] = {
    missing: [
      `${family} has no parameter ${parameter} to hold the required static pressure`,
      `Add ${parameter} to ${family}, or choose a parameter in Settings`,
    ],
    "wrong-kind": [
      `${parameter} in ${family} is not an HVAC pressure`,
      `Make ${parameter} an HVAC pressure in ${family}, or ${elsewhere}`,
    ],
    "read-only": [
      `${parameter} in ${family} is read-only: a formula or Revit sets it`,
      `Remove the formula from ${parameter} in ${family}, or ${elsewhere}`,
    ],
    "shared-type": [
      `${parameter} in ${family} is a type parameter that several units share, so Write needs the same required pressure for all of them`,
      `Make ${parameter} an instance parameter in ${family}, or ${elsewhere}`,
    ],
    unset: [
      `no parameter is chosen for the required static pressure of ${family}, so Write leaves it out`,
      "Choose a parameter in Settings",
    ],
  }[state];
  return {
    blocker: {
      kind: "write-target",
      elementId: unit.id,
      detail,
      effectInWg: null,
      closer: { kind: "ruling", note },
    },
    stops: STOPS_WRITE.has(state),
  };
}
