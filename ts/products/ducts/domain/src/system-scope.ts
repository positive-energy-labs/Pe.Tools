import { markOf } from "./terminal-flows.ts";
import { groupTree, pathTo } from "./topology.ts";
import type { DuctSnapshot } from "./types.ts";

type Snapshot = Pick<DuctSnapshot, "groups" | "nodes" | "segments"> &
  Partial<Pick<DuctSnapshot, "systems">>;

export const NO_SYSTEM = "no system";

export interface SystemEntry {
  name: string;
  classification: string | null;
  groups: string[];
  units: string[];
  terminals: number;
}

const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const ownedBy = (name: string, systemName: string | null | undefined) =>
  name === NO_SYSTEM ? !systemName : systemName === name;

export const groupsOfSystem = (snapshot: Pick<DuctSnapshot, "groups">, name: string) =>
  snapshot.groups.filter((g) =>
    name === NO_SYSTEM ? g.systemNames.length === 0 : g.systemNames.includes(name),
  );

export function systemsOf(snapshot: Snapshot): SystemEntry[] {
  const nodes = new Map(snapshot.nodes.map((n) => [n.id, n]));
  const classOf = new Map((snapshot.systems ?? []).map((s) => [s.name, s.classification]));
  const terminals = new Map<string, number>();
  for (const n of snapshot.nodes)
    if (n.kind === "terminal") {
      const key = n.systemName || NO_SYSTEM;
      terminals.set(key, (terminals.get(key) ?? 0) + 1);
    }
  const byName = new Map<string, SystemEntry>();
  for (const g of snapshot.groups)
    for (const name of g.systemNames.length ? g.systemNames : [NO_SYSTEM]) {
      const entry =
        byName.get(name) ??
        byName
          .set(name, {
            name,
            classification: name === NO_SYSTEM ? null : (classOf.get(name) ?? null),
            groups: [],
            units: [],
            terminals: terminals.get(name) ?? 0,
          })
          .get(name)!;
      entry.groups.push(g.id);
      for (const id of g.rootIds) {
        const node = nodes.get(id);
        const tag = markOf(node) ?? node?.family ?? null;
        if (tag && !entry.units.includes(tag)) entry.units.push(tag);
      }
    }
  return [...byName.values()].sort((a, b) =>
    a.name === NO_SYSTEM ? 1 : b.name === NO_SYSTEM ? -1 : natural.compare(a.name, b.name),
  );
}

export interface SystemScope {
  name: string;
  groups: readonly string[];
  pricing: ReadonlySet<string>;
  shared: ReadonlyMap<string, readonly string[]>;
  terminals: ReadonlySet<number>;
  units: ReadonlySet<number>;
  prices: ReadonlySet<number>;
  members: ReadonlySet<number>;
}

const scopes = new WeakMap<object, Map<string, SystemScope>>();

export function systemScope(snapshot: DuctSnapshot, name: string): SystemScope {
  const cache = scopes.get(snapshot) ?? scopes.set(snapshot, new Map()).get(snapshot)!;
  const hit = cache.get(name);
  if (hit) return hit;
  const groups = groupsOfSystem(snapshot, name);
  const ids = new Set(groups.map((g) => g.id));
  const own = new Set<number>();
  const terminals = new Set<number>();
  const pricing = new Set<string>();
  for (const e of [...snapshot.nodes, ...snapshot.segments]) {
    if (!e.groupId || !ids.has(e.groupId)) continue;
    if (!ownedBy(name, e.systemName)) continue;
    own.add(e.id);
    pricing.add(e.groupId);
    if ("kind" in e && e.kind === "terminal") terminals.add(e.id);
  }
  const units = new Set<number>();
  const prices = new Set(own);
  for (const g of groups) {
    if (!pricing.has(g.id)) continue;
    const tree = groupTree(snapshot, g.id);
    for (const t of tree.terminals)
      if (terminals.has(t)) for (const id of pathTo(tree.parent, t)) prices.add(id);
    const ports = [tree.root, ...tree.extraRoots].filter((p) => p?.equipment != null);
    const fed = ports.filter((p) => prices.has(p!.element)).map((p) => p!.equipment!);
    for (const u of fed.length ? fed : g.rootIds) units.add(u);
  }
  for (const u of units) prices.add(u);
  const shared = new Map(
    groups.flatMap((g) => {
      const others = g.systemNames.filter((n) => n !== name);
      return others.length ? [[g.id, others] as const] : [];
    }),
  );
  const scope: SystemScope = {
    name,
    groups: groups.map((g) => g.id),
    pricing,
    shared,
    terminals,
    units,
    prices,
    members: prices,
  };
  cache.set(name, scope);
  return scope;
}

export function sectionNames(
  snapshot: Pick<DuctSnapshot, "groups" | "nodes">,
  system: string,
): Map<string, string> {
  const nodes = new Map(snapshot.nodes.map((n) => [n.id, n]));
  const base = groupsOfSystem(snapshot, system).map((g) => {
    const units = [
      ...new Set(g.rootIds.map((id) => markOf(nodes.get(id)) ?? nodes.get(id)?.family ?? "unit")),
    ];
    return [g.id, `${system} · ${units.length ? units.join(", ") : "no fan"}`] as const;
  });
  const total = new Map<string, number>();
  for (const [, label] of base) total.set(label, (total.get(label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return new Map(
    base.map(([id, label]) => {
      const n = (seen.get(label) ?? 0) + 1;
      seen.set(label, n);
      return [id, total.get(label)! > 1 && n > 1 ? `${label} ${n}` : label];
    }),
  );
}

export function sectionsOf(
  snapshot: Pick<DuctSnapshot, "groups" | "nodes">,
  systems: readonly string[],
): Map<string, string> {
  const names = new Map<string, string>();
  for (const system of systems)
    for (const [g, label] of sectionNames(snapshot, system)) if (!names.has(g)) names.set(g, label);
  return names;
}

const unions = new WeakMap<object, Map<string, SystemScope>>();

export function scopeOf(snapshot: DuctSnapshot, systems: readonly string[]): SystemScope | null {
  if (!systems.length) return null;
  if (systems.length === 1) return systemScope(snapshot, systems[0]!);
  const cache = unions.get(snapshot) ?? unions.set(snapshot, new Map()).get(snapshot)!;
  const key = systems.join("\n");
  const hit = cache.get(key);
  if (hit) return hit;
  const scopes = systems.map((name) => systemScope(snapshot, name));
  const union = <T>(pick: (scope: SystemScope) => Iterable<T>) =>
    new Set(scopes.flatMap((scope) => [...pick(scope)]));
  const shared = new Map<string, readonly string[]>();
  const placed = new Set<string>();
  for (const scope of scopes)
    for (const g of scope.groups) {
      if (placed.has(g)) continue;
      placed.add(g);
      const others = scope.shared.get(g);
      if (others) shared.set(g, others);
    }
  const scope: SystemScope = {
    name: systems.join(" + "),
    groups: [...placed],
    pricing: union((s) => s.pricing),
    shared,
    terminals: union((s) => s.terminals),
    units: union((s) => s.units),
    prices: union((s) => s.prices),
    members: union((s) => s.members),
  };
  cache.set(key, scope);
  return scope;
}
