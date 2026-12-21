import type { DuctSnapshot } from "./types.ts";

export interface FanAssignment {
  unitId: number;
  systemId: number;
  system: string;
}

type Shape = Pick<DuctSnapshot, "groups" | "nodes"> & Partial<Pick<DuctSnapshot, "systems">>;

const indexes = new WeakMap<Shape, ReturnType<typeof buildIndex>>();
function buildIndex(snapshot: Shape) {
  const nodes = new Map<number, Shape["nodes"][number]>();
  const groups = new Map<number, Shape["groups"]>();
  const systems = new Map<string, NonNullable<Shape["systems"]>>();
  for (const node of snapshot.nodes) if (!nodes.has(node.id)) nodes.set(node.id, node);
  for (const group of snapshot.groups)
    for (const id of new Set(group.rootIds)) {
      const list = groups.get(id) ?? [];
      list.push(group);
      groups.set(id, list);
    }
  for (const system of snapshot.systems ?? []) {
    const list = systems.get(system.name) ?? [];
    list.push(system);
    systems.set(system.name, list);
  }
  return { nodes, groups, systems };
}
function indexOf(snapshot: Shape) {
  let index = indexes.get(snapshot);
  if (!index) indexes.set(snapshot, (index = buildIndex(snapshot)));
  return index;
}

export function fanCandidates(snapshot: Shape, unitId: number, group?: string): FanAssignment[] {
  const index = indexOf(snapshot);
  const unit = index.nodes.get(unitId);
  if (unit?.kind !== "equipment") return [];
  const classes = new Set(unit.connectors.map((c) => c.classification).filter(Boolean));
  const names = new Set(
    (index.groups.get(unitId) ?? [])
      .filter((g) => !group || g.id === group)
      .flatMap((g) => g.systemNames),
  );
  return [...names]
    .flatMap((name) => index.systems.get(name) ?? [])
    .filter((s) => s.baseEquipmentId == null && classes.has(s.classification))
    .map((s) => ({ unitId, systemId: s.id, system: s.name }))
    .sort((a, b) => a.system.localeCompare(b.system));
}
