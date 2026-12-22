import { calcsIn, reaches, runsOf, worstRun, type Calc } from "../calc-runs.ts";
import { systemsOf, systemScope } from "../system-scope.ts";
import type { DuctSnapshot } from "../types.ts";

import { splitOf } from "./loss-split.ts";
import { markOf } from "../terminal-flows.ts";

export function systemList(
  snapshot: DuctSnapshot,
  calcs: readonly Calc[] | null,
): import("@pe/ducts-contract/duct-systems/ducts-read").DuctsPricingData["analysis"]["systems"] {
  const nodes = new Map(snapshot.nodes.map((n) => [n.id, n]));
  const equipment = new Set(snapshot.nodes.filter((n) => n.kind === "equipment").map((n) => n.id));
  const systems = systemsOf(snapshot);
  for (const system of snapshot.systems ?? []) {
    if (systems.some((row) => row.name === system.name)) continue;
    const unit = system.baseEquipmentId == null ? null : nodes.get(system.baseEquipmentId);
    const name = markOf(unit) ?? unit?.family;
    systems.push({
      name: system.name,
      classification: system.classification,
      groups: [],
      units: name ? [name] : [],
      terminals: snapshot.nodes.filter(
        (node) => node.kind === "terminal" && node.systemName === system.name,
      ).length,
    });
  }
  return systems.map((system) => {
    const scope = systemScope(snapshot, system.name);
    const reached = calcs ? calcsIn(calcs, scope.prices) : [];
    const worst = calcs ? worstRun(calcs, scope.terminals) : null;
    const blocked = reached.some((calc) =>
      calc.blockers.some((b) => b.kind === "implausible-loss" && scope.prices.has(b.elementId)),
    );
    const runs = calcs ? runsOf(calcs) : [];
    const ended = new Set(runs.map((run) => run.terminal));
    const unknown =
      runs.some((run) => run.total == null && reaches(run, scope)) ||
      [...scope.terminals].some((terminal) => !ended.has(terminal));
    const rows = blocked || unknown ? undefined : worst?.rows;
    const first = snapshot.groups.find((g) => g.id === system.groups[0]);
    const lead = worst?.unit;
    const rated =
      lead != null ? nodes.get(lead)?.facts.find((f) => f.key === "externalStatic")?.value : null;
    return {
      key: system.name,
      kind: "system" as const,
      name: system.name,
      classification: system.classification,
      sub: [
        system.classification?.replace(/Air$/, ""),
        `${system.terminals} terminal${system.terminals === 1 ? "" : "s"}`,
        system.units.join(", ") || (system.groups.length ? "no fan" : "fan not read yet"),
        system.groups.length > 1 ? `${system.groups.length} networks` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      blocked,
      groups: system.groups,
      fanless: !!calcs && system.groups.length > 0 && !reached.length,
      rating: rated ?? null,
      id: first?.rootIds[0] ?? null,
      total: rows && worst ? worst.total : null,
      self: null,
      ft: null,
      selfFt: null,
      rate: null,
      unpriced: null,
      split: rows ? splitOf(snapshot, rows, equipment) : null,
      level: null,
      scale: null,
      critical: null,
      provisional: null,
      terminal: null,
      children: [],
    };
  });
}
