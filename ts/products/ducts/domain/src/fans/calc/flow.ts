import type { Blocker, FanPortRef } from "./types.ts";
import { isSegment, lineage, type Walk } from "./walk.ts";
import { REVIT_FLOW_SLOT } from "../../kernel/terminal-flow.ts";
import type { AssumedFlow } from "./assumed-flow.ts";

export interface FlowOptions {
  terminalFlowNote?: string;
  slots: { terminalFlow: string; fanFlow: string };
  terminalCfm: (elementId: number) => number | null;
  unitCfm?: (unitId: number) => { cfm: number; source: string } | null;
  sideStream?: { cfm: number; source: string } | null;
  splitPolicy?: "even" | "proportional";
  receivingDesignCfm?: Readonly<Record<number, number | null>>;
  receivingAssumedCfm?: ReadonlyMap<string, AssumedFlow>;
  only?: { end: number; cfm: number | null; source: string };
  ordinary?: boolean;
  siblingCfm?: (fan: FanPortRef) => { cfm: number; source: string } | null;
  name?: (id: number) => string;
}

interface Draw {
  sibling: number;
  terminal: number;
  junction: number;
  cfm: number | null;
  source: string | null;
}

interface Inflow {
  end: number;
  fan: FanPortRef | null;
  cfm: number | null;
  source: string;
}

export interface Flows {
  end: (number | null)[];
  endSource: (string | null)[];
  leg: Map<string, { cfm: number | null; ends: number; missing: string[]; sources: Set<string> }>;
  inflows: Inflow[];
  draws: Draw[];
}

export const legKey = (state: number, out: number | undefined) => `${state}>${out ?? ""}`;

export function flowsOf(
  w: Walk,
  opts: FlowOptions,
  block: (b: Omit<Blocker, "id">) => string,
): Flows {
  const isFanEnd = (e: Walk["ends"][number]) =>
    e.end.kind === "roster-fan-port" || e.end.kind === "joins-other-fan";
  const portShare = (e: Walk["ends"][number]) =>
    e.end.kind === "roster-fan-port" && e.end.fan && e.end.elementId === e.end.fan.unitId
      ? (opts.unitCfm?.(e.end.fan.unitId) ?? undefined)
      : undefined;
  const typedAt = (e: Walk["ends"][number]): number | undefined => portShare(e)?.cfm;
  const unitId = w.states[0]!.el.id;
  const isSource = (e: Walk["ends"][number]) =>
    e.end.kind === "roster-fan-port"
      ? !!e.end.fan && e.end.fan.portIndex === e.end.connector
      : e.end.kind === "joins-other-fan" &&
        (e.directionHint ? e.directionHint === "return" : !e.end.fan);
  const isInflow = (e: Walk["ends"][number]) => !!opts.ordinary && !opts.only && isSource(e);
  const inflowOf = (e: Walk["ends"][number]): Omit<Inflow, "end"> => {
    const fan = e.end.fan ?? null;
    if (!fan) return { fan, cfm: null, source: "unnamed stream; missing flow" };
    if (fan.unitId === unitId)
      return { fan, cfm: null, source: "this fan's own port; missing flow" };
    const design = opts.unitCfm?.(fan.unitId);
    if (design) return { fan, cfm: design.cfm, source: design.source };
    const assumed = opts.receivingAssumedCfm?.get(`${fan.unitId}:${fan.portIndex}`);
    if (assumed) return { fan, cfm: assumed.cfm, source: assumed.source };
    return { fan, cfm: null, source: "missing flow" };
  };
  const fanPorts = w.ends.filter((e) => isFanEnd(e) && !isInflow(e));
  const fanEnds = fanPorts.length;
  const untyped = fanPorts.filter((e) => typedAt(e) == null);
  const terminalAt = (e: Walk["ends"][number]) => {
    const node = w.states[e.state]!.el;
    return isSegment(node) ? null : opts.terminalCfm(node.id);
  };
  const draws: Draw[] = [];
  w.ends.forEach((e, i) => {
    if (!consumer(e)) return;
    const shared = w.ends.flatMap((t, k) =>
      t.end.kind === "terminal" && lineage(w, t.state).includes(e.state) ? [k] : [],
    );
    if (!shared.length) return;
    const flow = opts.siblingCfm?.(e.end.fan!) ?? null;
    const stated = shared.map((k) => terminalAt(w.ends[k]!));
    const weighted = stated.every((v) => v != null && v > 0);
    const total = weighted ? stated.reduce<number>((a, v) => a + v!, 0) : shared.length;
    shared.forEach((k, n) =>
      draws.push({
        sibling: i,
        terminal: k,
        junction: e.state,
        cfm: flow ? (flow.cfm * (weighted ? stated[n]! : 1)) / total : null,
        source: flow?.source ?? null,
      }),
    );
  });
  const drawOn = (k: number) => {
    const on = draws.filter((d) => d.terminal === k);
    return on.length === 0
      ? 0
      : on.some((d) => d.cfm == null)
        ? null
        : on.reduce((a, d) => a + d.cfm!, 0);
  };
  const shareAt = (e: Walk["ends"][number], k: number) => {
    const stated = terminalAt(e);
    const drawn = drawOn(k);
    if (drawn == null) return null;
    if (!drawn || stated == null) return stated;
    return stated >= drawn ? stated - drawn : null;
  };
  const terminalSum = w.ends.reduce(
    (sum, e, k) => sum + (e.end.kind === "terminal" ? (shareAt(e, k) ?? 0) : 0),
    0,
  );
  const typedSum = terminalSum + fanPorts.reduce((sum, e) => sum + (typedAt(e) ?? 0), 0);
  const missingTerminal = w.ends.some((e, k) => e.end.kind === "terminal" && shareAt(e, k) == null);
  const remainder = opts.sideStream && !missingTerminal ? opts.sideStream.cfm - typedSum : null;
  const receiving = (e: Walk["ends"][number]) =>
    e.end.fan
      ? opts.receivingAssumedCfm?.get(`${e.end.fan.unitId}:${e.end.fan.portIndex}`)
      : undefined;
  const weights = untyped.map(
    (e) => opts.receivingDesignCfm?.[e.end.fan?.unitId ?? e.end.elementId] ?? receiving(e)?.cfm,
  );
  const proportional =
    opts.splitPolicy === "proportional" && weights.every((v) => v != null && v > 0);
  const weightSum = weights.reduce<number>((sum, v) => sum + (v ?? 0), 0);
  const policy = proportional ? "proportional" : "even";
  const policySource =
    opts.splitPolicy === "proportional" && !proportional
      ? "splitPolicy:proportional -> even (receiving fan design flow missing or nonpositive)"
      : `splitPolicy:${policy}`;
  const end: (number | null)[] = [];
  const endSource: (string | null)[] = [];
  const inflows: Inflow[] = [];
  w.ends.forEach((e, i) => {
    let cfm: number | null = null;
    let source: string | null = null;
    if (opts.only) {
      [cfm, source] =
        i === opts.only.end ? [opts.only.cfm, opts.only.source] : [0, "outside chain"];
    } else if (e.end.kind === "sibling-fan") {
      [cfm, source] = [0, "sibling-fan"];
    } else if (isInflow(e)) {
      const inflow = inflowOf(e);
      inflows.push({ end: i, ...inflow });
      [cfm, source] = [inflow.cfm, `inflow:${inflow.source}`];
    } else if (e.end.kind === "terminal") {
      const flow = shareAt(e, i);
      [cfm, source] =
        flow != null
          ? [flow, drawOn(i) ? "terminal less sibling draws" : "terminal"]
          : [null, null];
    } else if (isFanEnd(e)) {
      const own = portShare(e);
      const at = untyped.indexOf(e);
      const share =
        remainder != null && remainder >= 0 && at >= 0
          ? remainder * (proportional ? weights[at]! / weightSum : 1 / untyped.length)
          : null;
      [cfm, source] =
        own != null
          ? [own.cfm, `unit design flow ${own.source}; ${policySource} applies to remainder`]
          : share != null
            ? [
                share,
                `side-stream:${opts.sideStream!.source}; ${policySource}${proportional && receiving(e) ? `; receiving ${receiving(e)!.source}` : ""}`,
              ]
            : [null, null];
    }
    if (
      cfm == null &&
      (opts.only ? i === opts.only.end : e.end.kind === "terminal" || isFanEnd(e))
    ) {
      const terminal = e.end.kind === "terminal";
      const causedBy = w.states[e.state]!.causedBy;
      e.blockerIds.push(
        block({
          kind: "no-flow",
          elementId: e.end.elementId,
          ...(e.end.connector == null ? {} : { connector: e.end.connector }),
          ...(causedBy ? { causedBy } : {}),
          effectInWg: null,
          detail: opts.only
            ? "the chain carries no flow; type one"
            : terminal && terminalAt(e) != null
              ? `this shared terminal states ${terminalAt(e)} cfm, less than its siblings draw (${drawOn(i) ?? "unknown"})`
              : terminal
                ? `this terminal has no design flow: nothing typed, no load, and '${opts.slots.terminalFlow === REVIT_FLOW_SLOT ? "Revit Flow" : opts.slots.terminalFlow}' is empty`
                : remainder != null && remainder < 0
                  ? "the receiving units' design flows at their ports: their total exceeds this unit's design flow; no nonnegative remainder to split"
                  : fanEnds === 1
                    ? `the fan's own flow into this end has no typed share or unit design-flow value`
                    : `the fan's own flow splits across ${fanEnds} receiving fan/merge ends; no unit design flow or complete typed shares are available`,
          closer: {
            kind: terminal ? "default" : "ruling",
            note: terminal
              ? terminalAt(e) == null && opts.terminalFlowNote
                ? opts.terminalFlowNote
                : "type the terminal's cfm, or choose another airflow parameter in Settings"
              : `type the end shares, or set the unit's '${opts.slots.fanFlow}'`,
          },
        }),
      );
    }
    end.push(cfm);
    endSource.push(source);
  });

  const leg: Flows["leg"] = new Map();
  const inflowEnds = new Set(inflows.map((x) => x.end));
  const outletKeys = new Set<string>();
  w.ends.forEach((e, i) => {
    if (inflowEnds.has(i)) return;
    const chain = lineage(w, e.state);
    chain.forEach((s, k) => {
      const out = k + 1 < chain.length ? w.states[chain[k + 1]!]!.via : e.out;
      outletKeys.add(legKey(s, out));
    });
  });
  w.ends.forEach((e, i) => {
    const chain = lineage(w, e.state);
    chain.forEach((s, k) => {
      const out = k + 1 < chain.length ? w.states[chain[k + 1]!]!.via : e.out;
      const key = legKey(s, out);
      const at = leg.get(key) ?? { cfm: 0, ends: 0, missing: [], sources: new Set<string>() };
      if (inflowEnds.has(i) && outletKeys.has(key)) {
        leg.set(key, at);
        return;
      }
      if (end[i] == null) {
        at.cfm = null;
        at.missing.push(...e.blockerIds.filter((b) => b.startsWith("no-flow:")));
      } else if (at.cfm != null) at.cfm += end[i]!;
      if (end[i] != null) {
        at.ends++;
        at.sources.add(endSource[i]!);
      }
      leg.set(key, at);
    });
  });
  const unknown = new Map<number, string>();
  for (const d of draws) {
    const s = w.ends[d.sibling]!;
    if (d.cfm == null && !unknown.has(d.sibling)) {
      const id = block({
        kind: "no-flow",
        elementId: s.end.elementId,
        ...(s.end.connector == null ? {} : { connector: s.end.connector }),
        effectInWg: null,
        detail: "this sibling unit draws from a shared terminal; its design flow is unknown",
        closer: {
          kind: "ruling",
          note: `set the unit's '${opts.slots.fanFlow}', or type the unit's flow`,
        },
      });
      s.blockerIds.push(id);
      unknown.set(d.sibling, id);
    }
    const chain = lineage(w, w.ends[d.terminal]!.state);
    const from = chain.indexOf(d.junction);
    chain.forEach((st, k) => {
      if (k < from) return;
      const out = k + 1 < chain.length ? w.states[chain[k + 1]!]!.via : w.ends[d.terminal]!.out;
      const at = leg.get(legKey(st, out))!;
      if (d.cfm == null) {
        at.cfm = null;
        at.missing.push(unknown.get(d.sibling)!);
      } else if (at.cfm != null) at.cfm += d.cfm;
      at.sources.add(
        `sibling ${opts.name?.(s.end.fan!.unitId) ?? "unit"}: ${d.source ?? "unknown"}`,
      );
    });
  }
  return { end, endSource, leg, inflows, draws };
}

const consumer = (e: Walk["ends"][number]) =>
  e.end.kind === "sibling-fan" &&
  !!e.end.fan &&
  e.end.elementId === e.end.fan.unitId &&
  e.reached != null &&
  e.state !== 0;

export const sharedTerminal = (w: Walk, i: number) =>
  w.ends[i]!.end.kind === "terminal" &&
  w.ends.some((e) => consumer(e) && lineage(w, w.ends[i]!.state).includes(e.state));

export function stateFlow(f: Flows, s: number): number | null {
  let sum = 0;
  for (const [key, v] of f.leg) {
    if (!key.startsWith(`${s}>`)) continue;
    if (v.cfm == null) return null;
    sum += v.cfm;
  }
  return sum;
}
