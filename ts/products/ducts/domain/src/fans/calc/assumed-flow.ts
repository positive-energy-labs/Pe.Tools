import type { Capture } from "../../capture.ts";
import type { FanPort } from "../../roster.ts";
import type { CalcSnapshot } from "./build.ts";
import {
  foreignOwners,
  graphOf,
  isSegment,
  terminateMerges,
  walkFrom,
  type Graph,
  type WalkOptions,
} from "./walk.ts";

export interface AssumedFlow {
  cfm: number;
  source: string;
}
const cache = new WeakMap<Capture<CalcSnapshot>, Map<string, Map<string, AssumedFlow>>>();

const designed = (unit: Graph["all"][number]) =>
  !isSegment(unit) && unit.facts.some((f) => f.key === "fanFlow" && f.value != null && f.value > 0);

export function assumedFanFlows(
  snapshot: Capture<CalcSnapshot>,
  roster: readonly FanPort[],
  terminalCfm: (elementId: number) => number | null,
  cfmKey: string,
  options: Omit<WalkOptions, "roster" | "owners">,
): Map<string, AssumedFlow> {
  const key = JSON.stringify([
    cfmKey,
    roster.map((p) => [p.unitId, p.portIndex, p.inletPortIndex, p.kind]),
    options,
  ]);
  let variants = cache.get(snapshot);
  if (!variants) {
    variants = new Map();
    cache.set(snapshot, variants);
  }
  const saved = variants.get(key);
  if (saved) return saved;
  const g = graphOf(snapshot);
  const owners = new Map<number, ReturnType<typeof foreignOwners>>();
  const direct = new Map<string, Map<number, number | null>>();
  const receiving = new Map<string, Set<string>>();
  const bySide = new Map<
    string,
    {
      unitId: number;
      ref: string;
      erv: boolean;
      terminals: Map<number, number | null>;
      receiving: Set<string>;
    }
  >();
  const result = new Map<string, AssumedFlow>();
  for (const fan of roster) {
    const unit = g.byId.get(fan.unitId);
    if (!unit) continue;
    if (!owners.has(unit.id)) owners.set(unit.id, foreignOwners(g, roster, unit));
    const erv = fan.kind === "erv";
    const ref = `${fan.unitId}:${fan.portIndex}`;
    const sides = [fan.portIndex, fan.inletPortIndex].filter((p): p is number => p != null);
    const terminalSides: Map<number, number | null>[] = [];
    const others = new Set<string>();
    for (const connector of new Set(sides)) {
      const w = walkFrom(g, unit, connector, { ...options, roster, owners: owners.get(unit.id) });
      terminateMerges(w, roster);
      const terminals = new Map<number, number | null>();
      const sideReceiving = new Set<string>();
      for (const e of w.ends) {
        const n = g.byId.get(e.end.elementId);
        if (e.end.kind === "terminal" && n && !isSegment(n)) {
          const flow = terminalCfm(n.id);
          terminals.set(n.id, flow);
        }
        const reached = e.end.connector == null ? undefined : g.byId.get(e.end.elementId);
        const reachedDir =
          reached && !isSegment(reached)
            ? reached.connectors.find((c) => c.index === e.end.connector)?.direction
            : undefined;
        const ownDir = unit.connectors.find((c) => c.index === connector)?.direction;
        if (
          !erv &&
          e.end.kind === "roster-fan-port" &&
          e.end.fan &&
          e.end.fan.unitId !== fan.unitId &&
          ownDir === "out" &&
          reachedDir === "in"
        ) {
          others.add(`${e.end.fan.unitId}:${e.end.fan.portIndex}`);
          sideReceiving.add(`${e.end.fan.unitId}:${e.end.fan.portIndex}`);
        }
      }
      if (!erv || connector === fan.portIndex) terminalSides.push(terminals);
      bySide.set(`port:${fan.unitId}:${connector}`, {
        unitId: fan.unitId,
        ref,
        erv,
        terminals: erv ? new Map() : terminals,
        receiving: sideReceiving,
      });
    }
    const sum = (m: Map<number, number | null>) =>
      [...m.values()].reduce<number>((a, v) => a + (v ?? 0), 0);
    const served =
      terminalSides.find((side) => [...side.values()].some((v) => v == null)) ??
      terminalSides.sort((a, b) => sum(b) - sum(a))[0] ??
      new Map<number, number | null>();
    direct.set(ref, served);
    receiving.set(ref, others);
  }
  for (const fan of roster) {
    const ref = `${fan.unitId}:${fan.portIndex}`;
    const unit = g.byId.get(fan.unitId);
    if (!unit || designed(unit)) continue;
    const terminals = new Map(direct.get(ref));
    if (!terminals.size)
      for (const other of receiving.get(ref) ?? [])
        for (const [id, flow] of direct.get(other) ?? []) terminals.set(id, flow);
    if ([...terminals.values()].some((v) => v == null)) continue;
    const cfm = [...terminals.values()].reduce<number>((a, v) => a + v!, 0);
    const connectorFlow = unit.connectors
      .filter((c) => c.index === fan.portIndex || c.index === fan.inletPortIndex)
      .reduce((max, c) => Math.max(max, c.flowCfm ?? 0), 0);
    if (cfm > 0)
      result.set(ref, {
        cfm,
        source: `derived from served terminals (assumed); ${terminals.size} covered terminals${direct.get(ref)?.size ? "" : "; via receiving fan"}`,
      });
    else if (fan.kind === "erv") continue;
    else if (connectorFlow > 0)
      result.set(ref, {
        cfm: connectorFlow,
        source: "unit connector flowCfm (assumed); served terminal sum unavailable",
      });
  }
  for (const [key, side] of bySide) {
    const unit = g.byId.get(side.unitId)!;
    if (designed(unit)) continue;
    const paired = side.terminals.size
      ? side.terminals
      : (direct.get(side.ref) ?? new Map<number, number | null>());
    const terminals = new Map(paired);
    if (!terminals.size)
      for (const other of side.receiving)
        for (const [id, flow] of direct.get(other) ?? []) terminals.set(id, flow);
    if ([...terminals.values()].some((v) => v == null)) continue;
    const cfm = [...terminals.values()].reduce<number>((a, v) => a + v!, 0);
    const connectorFlow = unit.connectors.reduce((max, c) => Math.max(max, c.flowCfm ?? 0), 0);
    if (cfm > 0)
      result.set(key, {
        cfm,
        source: `derived from served terminals (assumed); side ${key}, ${terminals.size} covered terminals${side.terminals.size ? "" : paired.size ? "; via paired side" : "; via receiving fan"}`,
      });
    else if (side.erv) continue;
    else if (connectorFlow > 0)
      result.set(key, {
        cfm: connectorFlow,
        source: "unit connector flowCfm (assumed); served terminal sum unavailable",
      });
  }
  if (variants.size >= 8) variants.delete(variants.keys().next().value!);
  variants.set(key, result);
  return result;
}
