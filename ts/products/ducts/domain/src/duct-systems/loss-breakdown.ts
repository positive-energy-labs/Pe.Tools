import type { Row } from "../calc-runs.ts";
import type { DuctSnapshot } from "../types.ts";
import { familyTypeName as typeLabel } from "@pe/host-contracts/agent/subject-ref";

type LossPart = "unit" | "duct" | "terminal";

export interface LossGroup {
  key: string;
  part: LossPart;
  element: "duct" | "fitting" | "unit" | "terminal";
  label: string;
  dp: number;
  ids: number[];
  unpriced: number;
}

export function lossGroups(
  snapshot: DuctSnapshot,
  rows: readonly Row[],
  { bySize = false }: { bySize?: boolean } = {},
): LossGroup[] {
  const nodes = new Map(snapshot.nodes.map((n) => [n.id, n]));
  const segments = new Map(snapshot.segments.map((s) => [s.id, s]));
  const groups = new Map<string, LossGroup>();
  for (const row of rows) {
    const node = nodes.get(row.id);
    const segment = segments.get(row.id);
    const part: LossPart =
      row.kind === "terminal" ? "terminal" : node?.kind === "equipment" ? "unit" : "duct";
    const element: LossGroup["element"] =
      part === "terminal" ? "terminal" : part === "unit" ? "unit" : segment ? "duct" : "fitting";
    const base = segment
      ? segment.type?.trim() || segment.kind
      : node
        ? typeLabel(node) || node.kind
        : row.kind.startsWith("tap")
          ? "tap fitting"
          : "element not in snapshot";
    const size = bySize ? (segment?.size ?? node?.connectors[0]?.size ?? "") : "";
    const label = size ? `${base} ${size}` : base;
    const key = `${part}|${element}|${label}`;
    let group = groups.get(key);
    if (!group)
      groups.set(key, (group = { key, part, element, label, dp: 0, ids: [], unpriced: 0 }));
    if (row.dp == null || row.error) group.unpriced++;
    group.dp += row.dp ?? 0;
    if (!group.ids.includes(row.id)) group.ids.push(row.id);
  }
  const order: Record<LossPart, number> = { unit: 0, duct: 1, terminal: 2 };
  return [...groups.values()].sort((a, b) => order[a.part] - order[b.part] || b.dp - a.dp);
}
