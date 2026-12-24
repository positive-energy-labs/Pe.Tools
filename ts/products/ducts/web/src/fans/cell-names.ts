import { decode } from "@pe/host-contracts/agent/subject-ref";
import { elementLabeler } from "@pe/ducts-domain/element-label";
import { modelValue } from "@pe/ducts-domain/calc/inputs";
import type { FansCalcData } from "./context.ts";

const uniqueIdOf = (code: string | undefined) => {
  const ref = code === undefined ? null : decode(code);
  return ref?.ok && ref.value.keyKind === "UniqueId" ? ref.value.key : null;
};

export function fanCells(read: FansCalcData | null | undefined, rows = read?.rows ?? []) {
  const snapshot = read && "nodes" in read.calcSnapshot ? read.calcSnapshot : null;
  const label = snapshot && elementLabeler(snapshot, { unique: true });
  return {
    nameOf: (code: string) => {
      const key = uniqueIdOf(code);
      const element =
        snapshot && [...snapshot.nodes, ...snapshot.segments].find((e) => e.uniqueId === key);
      return element && label
        ? label(element.id)
        : rows.find((row) => row.uniqueId === key)?.mark || null;
    },
    current: ([cell, code]: readonly [string, ...string[]]) => {
      const key = uniqueIdOf(code);
      const role = cell === "roles" && code ? read?.rulings.roles[code] : undefined;
      if (role) return { role };
      return snapshot && key ? modelValue(snapshot, cell, key) : undefined;
    },
  };
}
