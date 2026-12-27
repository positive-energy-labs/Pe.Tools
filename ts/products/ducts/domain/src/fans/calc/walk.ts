import type { DuctsCriteriaLayer } from "@pe/ducts-contract/duct-inputs";
import { subjectKey } from "@pe/ducts-contract/finding-key.neutral";
import type { Capture } from "../../capture.ts";
import type { CalcSnapshot } from "../../input-snapshot.ts";
import { isTap } from "../../kernel/fitting-facts.ts";
import type { FanPort } from "../../roster.ts";
import type { DuctSnapshot } from "../../types.ts";
import {
  applyConnectorPairRulings,
  candidatesOf,
  classOf,
  connectorKey,
  autoJoinRule,
  isVacant,
  nearOf,
  peerTarget,
  type ConnectorPairRuling,
  type Element,
  type Near,
} from "../../kernel/inferred-joins.ts";
import type { Blocker, EndRuling, FanPortRef, HealProposal, PathEnd, Side } from "./types.ts";
import { acceptedJoin, proposeHeals } from "./heal.ts";
import { elementLabeler } from "../../element-label.ts";
import { elementSubject } from "../../work-subject.ts";

type Connector = Element["connectors"][number];

export interface Graph {
  capture: Capture<CalcSnapshot>;
  all: readonly Element[];
  byId: ReadonlyMap<number, Element>;
  near: ReadonlyMap<string, Near>;
  candidateBoxIn: number | null;
  name: (id: number) => string;
}
export const graphOf = (s: Capture<CalcSnapshot>): Graph => {
  const near = nearOf(s.issues);
  const all = spliceInline([...s.nodes, ...s.segments], s.issues, near);
  return {
    capture: s,
    all,
    byId: new Map(all.map((e) => [e.id, e])),
    near,
    candidateBoxIn: s.tolerances?.candidateBoxIn ?? null,
    name: elementLabeler(s),
  };
};
export const isSegment = (e: Element): e is DuctSnapshot["segments"][number] => "polyline" in e;

// TODO: 2026-12-21 Split the host at the inline part before pricing a branch between that part and the nearer end.
function spliceInline(
  all: Element[],
  issues: DuctSnapshot["issues"] | undefined,
  near: Map<string, Near>,
): Element[] {
  const byId = new Map(all.map((e) => [e.id, e]));
  const copy = (id: number) => {
    const e = byId.get(id)!;
    const c = { ...e, connectors: e.connectors.map((x) => ({ ...x })) } as Element;
    byId.set(id, c);
    return c;
  };
  const port = (e: Element, index: number) => e.connectors.find((c) => c.index === index)!;
  for (const issue of issues ?? []) {
    if (issue.kind !== "inline" || !issue.inline) continue;
    const { segmentId, atFt, ports } = issue.inline;
    const partEl = byId.get(issue.elementId);
    const hostEl = byId.get(segmentId);
    if (!partEl || !hostEl || !isSegment(hostEl) || ports.length !== 2) continue;
    if (
      ports.some((i) => !partEl.connectors.find((c) => c.index === i) || !isVacant(port(partEl, i)))
    )
      continue;
    const first = atFt <= dist(hostEl.polyline[0]!, hostEl.polyline.at(-1)!) / 2;
    const end = hostEl.connectors
      .filter((c) => c.kind !== "curve")
      .sort(
        (a, b) =>
          dist(a.point, hostEl.polyline[first ? 0 : hostEl.polyline.length - 1]!) -
          dist(b.point, hostEl.polyline[first ? 0 : hostEl.polyline.length - 1]!),
      )[0];
    if (!end) continue;
    const [outer, inner] = first ? [ports[0]!, ports[1]!] : [ports[1]!, ports[0]!];
    const part = copy(partEl.id);
    const host = copy(hostEl.id);
    const wasPeer = port(host, end.index).peer;
    const was = peerTarget(port(host, end.index));
    port(part, outer).peer = wasPeer;
    if (was && byId.has(was.elementId)) {
      const other = copy(was.elementId);
      const back = other.connectors.find((c) => c.index === was.connector);
      if (back) back.peer = { kind: "element", target: { elementId: part.id, connector: outer } };
    }
    const measured = isVacant(port(host, end.index))
      ? near.get(connectorKey(host.id, end.index))
      : undefined;
    if (measured) near.set(connectorKey(part.id, outer), measured);
    port(part, inner).peer = {
      kind: "element",
      target: { elementId: host.id, connector: end.index },
    };
    port(host, end.index).peer = {
      kind: "element",
      target: { elementId: part.id, connector: inner },
    };
  }
  return all.map((e) => byId.get(e.id)!);
}
const dist = (p: readonly number[], q: readonly number[]) =>
  Math.hypot(...p.map((v, k) => v - q[k]!));

interface State {
  el: Element;
  in: number | undefined;
  parent: number;
  via: number | undefined;
  depth: number;
  cls: string | null;
  blockerIds: string[];
  merge?: "class-change" | "branch-tap";
  mergeOwner?: FanPort;
  mergeTiedOwners?: readonly FanPort[];
  at?: number[];
  causedBy?: string;
}

interface LoopRejoin {
  state: number;
  elementId: number;
  viaLeg: string;
  members: readonly number[];
}

interface WalkUncoveredPeer {
  state: number;
  elementId: number;
  connector: number;
  reason: "unresolved" | "excluded";
  target?: { elementId: number; connector: number } | null;
}

export interface ForeignOwner {
  port: FanPort;
  tied: readonly FanPort[];
  hops: number;
}

export interface End {
  state: number;
  out: number | undefined;
  end: PathEnd;
  blockerIds: string[];
  directionHint?: "supply" | "return";
  reached?: "inlet" | "discharge";
}

export interface Walk {
  states: State[];
  ends: End[];
  blockers: Map<string, Blocker>;
  depth: Map<number, number>;
  rejoins: LoopRejoin[];
  uncoveredPeers: WalkUncoveredPeer[];
  autoJoins: {
    from: readonly [number, number];
    to: readonly [number, number];
    gapIn: number;
    note: string;
  }[];
  heals: { proposal: HealProposal; state: number; out: number; cause?: string }[];
  capped: { elementId: number; connector: number }[];
  searchBoundExceeded?: ReturnType<typeof autoJoinRule>["searchBoundExceeded"];
}

export interface WalkOptions {
  roster: readonly FanPort[];
  rulings?: readonly ConnectorPairRuling[];
  endRulings?: readonly EndRuling[];
  assumeHeals?: boolean;
  owners?: ReadonlyMap<number, ForeignOwner>;
  criteria?: DuctsCriteriaLayer;
}

const floodCache = new WeakMap<Capture<CalcSnapshot>, Map<number, Map<number, number>>>();

function floodFrom(g: Graph, from: number): Map<number, number> {
  let byUnit = floodCache.get(g.capture);
  if (!byUnit) {
    byUnit = new Map();
    floodCache.set(g.capture, byUnit);
  }
  const hit = byUnit.get(from);
  if (hit) return hit;
  const hops = new Map<number, number>([[from, 0]]);
  const queue = [from];
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!;
    const d = hops.get(id)! + 1;
    for (const c of g.byId.get(id)?.connectors ?? []) {
      const to = peerTarget(c)?.elementId;
      if (to != null && !hops.has(to)) {
        hops.set(to, d);
        queue.push(to);
      }
    }
  }
  byUnit.set(from, hops);
  return hops;
}

export function foreignOwners(
  g: Graph,
  roster: readonly FanPort[],
  unit: Element,
): Map<number, ForeignOwner> {
  const own = floodFrom(g, unit.id);
  const owners = new Map<number, { port: FanPort; tied: FanPort[]; hops: number }>();
  const units = new Map<number, FanPort>();
  for (const p of roster) if (p.unitId !== unit.id && !units.has(p.unitId)) units.set(p.unitId, p);
  for (const [id, port] of units) {
    if (own.has(id)) continue;
    for (const [e, hops] of floodFrom(g, id)) {
      const prior = owners.get(e);
      if (!prior || hops < prior.hops) owners.set(e, { port, tied: [port], hops });
      else if (hops === prior.hops) prior.tied.push(port);
    }
  }
  return owners;
}

export const legId = (elementId: number, inC: number | undefined, out: number | undefined) =>
  `${elementId}:${inC ?? ""}>${out ?? ""}`;

function rosterRef(
  roster: readonly FanPort[],
  unitId: number,
  connector: number | undefined,
): FanPortRef | null {
  const own = roster.filter((p) => p.unitId === unitId);
  const hit =
    own.find((p) => p.portIndex === connector) ??
    own.find((p) => p.inletPortIndex === connector) ??
    own[0];
  return hit ? { unitId: hit.unitId, portIndex: hit.portIndex } : null;
}

const reachedPort = (
  roster: readonly FanPort[],
  unitId: number,
  connector: number | undefined,
): End["reached"] =>
  roster.some((p) => p.unitId === unitId && p.portIndex === connector)
    ? "discharge"
    : roster.some((p) => p.unitId === unitId && p.inletPortIndex === connector)
      ? "inlet"
      : undefined;

function nearestOf(near: Near | undefined, g: Graph, withinIn: number) {
  const choices: { label: string; gapIn: number; state: string }[] = [];
  for (const p of near?.ports ?? []) {
    const el = g.byId.get(p.elementId);
    const c = el?.connectors.find((x) => x.index === p.connector);
    if (c)
      choices.push({
        label: g.name(p.elementId),
        gapIn: p.gapIn,
        state: isVacant(c)
          ? "vacant"
          : c.peer.kind === "unresolved"
            ? "occupied (unresolved peer)"
            : c.peer.kind === "excluded"
              ? "occupied (excluded peer)"
              : "occupied",
      });
    else if (!el)
      choices.push({
        label: `#${p.elementId}:${p.connector} (outside this read)`,
        gapIn: p.gapIn,
        state: `${p.partnerVacant ? "vacant" : "occupied"}, unavailable outside this read`,
      });
  }
  for (const body of near?.bodies ?? [])
    if (g.byId.has(body.segmentId))
      choices.push({
        label: `${g.name(body.segmentId)} (its body)`,
        gapIn: body.gapIn,
        state: "occupied surface (no vacant port)",
      });
    else
      choices.push({
        label: `segment ${body.segmentId} (its body, outside this read)`,
        gapIn: body.gapIn,
        state: "occupied surface, unavailable outside this read",
      });
  return choices.filter((c) => c.gapIn <= withinIn).sort((x, y) => x.gapIn - y.gapIn)[0];
}

export const mintBlocker = (g: Graph, b: Omit<Blocker, "id">, causedBy?: string): Blocker => {
  const element = g.byId.get(b.elementId);
  return {
    id: element ? subjectKey(b.kind, element, b.connector) : `${b.kind}:unkeyed`,
    ...b,
    ...(element ? { subject: elementSubject(element) } : {}),
    ...(causedBy ? { causedBy } : {}),
  };
};

const offsetSummary = (c: { axialIn?: number | null; lateralIn?: number | null }) => {
  if (c.axialIn == null && c.lateralIn == null) return "";
  if (c.axialIn != null && c.axialIn < -1e-6)
    return ` (axial ${c.axialIn.toFixed(3)} in overlap, lateral ${(c.lateralIn ?? 0).toFixed(3)} in)`;
  if (c.lateralIn != null && c.lateralIn > 1e-6)
    return ` (axial ${(c.axialIn ?? 0).toFixed(3)} in, lateral ${c.lateralIn.toFixed(3)} in)`;
  return "";
};

export function walkFrom(
  g: Graph,
  unit: Element,
  connector: number | undefined,
  opts: WalkOptions,
): Walk {
  const rosterUnits = new Set(opts.roster.map((p) => p.unitId));
  const searchIn = g.candidateBoxIn ?? 0;
  const join = autoJoinRule(opts.criteria, g.candidateBoxIn);
  const { searchBoundExceeded } = join;
  const autoJoins: Walk["autoJoins"] = [];
  const heals: Walk["heals"] = [];
  const capped: Walk["capped"] = [];
  const joinedPorts = new Map<string, number>();
  const states: State[] = [
    { el: unit, in: undefined, parent: -1, via: undefined, depth: 0, cls: null, blockerIds: [] },
  ];
  const ends: End[] = [];
  const blockers = new Map<string, Blocker>();
  const depth = new Map<number, number>([[unit.id, 0]]);
  const stateOfElement = new Map<number, number>([[unit.id, 0]]);
  const rejoins: LoopRejoin[] = [];
  const seenRejoinEdges = new Set<string>();
  const uncoveredPeers: WalkUncoveredPeer[] = [];

  const cycleMembers = (fromState: number, targetId: number): number[] => {
    const otherState = stateOfElement.get(targetId);
    if (otherState == null) return [states[fromState]!.el.id, targetId].sort((a, b) => a - b);
    const chainA: number[] = [];
    for (let k = fromState; k >= 0; k = states[k]!.parent) chainA.push(k);
    const setA = new Set(chainA);
    const chainB: number[] = [];
    let lca = -1;
    for (let k = otherState; k >= 0; k = states[k]!.parent) {
      chainB.push(k);
      if (setA.has(k)) {
        lca = k;
        break;
      }
    }
    const members = new Set<number>([targetId]);
    for (const k of chainA) {
      members.add(states[k]!.el.id);
      if (k === lca) break;
    }
    for (const k of chainB) {
      members.add(states[k]!.el.id);
      if (k === lca) break;
    }
    return [...members].sort((a, b) => a - b);
  };

  const recordRejoin = (fromState: number, targetId: number, via: number) => {
    const fromEl = states[fromState]!.el.id;
    const edgeKey = `${Math.min(fromEl, targetId)}|${Math.max(fromEl, targetId)}`;
    if (seenRejoinEdges.has(edgeKey)) return;
    seenRejoinEdges.add(edgeKey);
    rejoins.push({
      state: fromState,
      elementId: targetId,
      viaLeg: legId(fromEl, states[fromState]!.in, via),
      members: cycleMembers(fromState, targetId),
    });
  };

  const block = (b: Omit<Blocker, "id">, causedBy?: string) => {
    const minted = mintBlocker(g, b, causedBy);
    if (!blockers.has(minted.id)) blockers.set(minted.id, minted);
    return minted.id;
  };
  const end = (
    state: number,
    out: number | undefined,
    e: PathEnd,
    blockerIds: string[] = [],
    reached?: End["reached"],
  ) => ends.push({ state, out, end: e, blockerIds, ...(reached ? { reached } : {}) });

  const queue: number[] = [];
  const exits = (s: State) => s.el.connectors.filter((o) => o.index !== s.in);

  const enter = (
    e: Element,
    ci: number | undefined,
    parent: number,
    via: number,
    carry: string[],
    cause?: string,
    at?: number[],
  ) => {
    const p = states[parent]!;
    const d = p.depth + 1;
    const causedBy = cause ?? p.causedBy;
    if (!depth.has(e.id)) depth.set(e.id, d);
    if (rosterUnits.has(e.id) || e.id === unit.id) {
      const fan = rosterRef(opts.roster, e.id, ci) ?? { unitId: e.id, portIndex: ci ?? 0 };
      return end(
        parent,
        via,
        { kind: "roster-fan-port", elementId: e.id, connector: ci ?? 0, fan },
        carry,
        reachedPort(opts.roster, e.id, ci),
      );
    }
    if (stateOfElement.has(e.id)) {
      recordRejoin(parent, e.id, via);
      return;
    }
    const c = e.connectors.find((x) => x.index === ci);
    if (!isSegment(e) && e.kind === "cap") {
      stateOfElement.set(e.id, parent);
      return;
    }
    if (!isSegment(e) && e.kind === "equipment" && e.connectors.length !== 2) {
      stateOfElement.set(e.id, parent);
      const id = block(
        {
          kind: "equipment-pairing",
          elementId: e.id,
          connector: ci,
          effectInWg: null,
          detail: `${g.name(e.id)} has ${e.connectors.length} duct connectors and is not a roster fan; which one air leaves by is not known`,
          closer: {
            kind: "ruling",
            note: `rule a connector pair through ${g.name(e.id)}, or confirm it as a roster fan`,
          },
        },
        causedBy,
      );
      return end(parent, via, { kind: "open-end", elementId: e.id, connector: ci }, [...carry, id]);
    }
    const blockerIds = [...carry];
    const cls = classOf(c?.classification) ?? p.cls;
    const branchTap =
      !isSegment(e) &&
      isTap(e) &&
      (!isSegment(p.el) || p.el.connectors.find((port) => port.index === via)?.kind !== "curve");
    const otherConnector = branchTap ? e.connectors.find((x) => x.index !== ci) : undefined;
    const landing = otherConnector ? peerTarget(otherConnector)?.elementId : undefined;
    const mergeForeign = landing == null ? undefined : opts.owners?.get(landing);
    const mergeOwner = mergeForeign?.port;
    const mergeTiedOwners =
      mergeForeign && mergeForeign.tied.length > 1 ? mergeForeign.tied : undefined;
    const terminal = !isSegment(e) && e.kind === "terminal";
    const merge = mergeOwner
      ? ("branch-tap" as const)
      : !terminal && p.cls && cls && cls !== p.cls
        ? ("class-change" as const)
        : undefined;
    const s = states.length;
    stateOfElement.set(e.id, s);
    states.push({
      el: e,
      in: ci,
      parent,
      via,
      depth: d,
      cls,
      blockerIds,
      ...(merge ? { merge } : {}),
      ...(mergeOwner ? { mergeOwner } : {}),
      ...(mergeTiedOwners ? { mergeTiedOwners } : {}),
      ...(causedBy ? { causedBy } : {}),
      ...(at ? { at } : {}),
    });
    if (!isSegment(e) && e.kind === "terminal")
      return end(s, undefined, { kind: "terminal", elementId: e.id, connector: ci });
    queue.push(s);
  };

  const leave = (s: number, c: Connector) => {
    const st = states[s]!;
    switch (c.peer.kind) {
      case "element": {
        const to = c.peer.target;
        const target = g.byId.get(to.elementId);
        if (target) return enter(target, to.connector, s, c.index, []);
        const id = block(
          {
            kind: "open-end",
            elementId: st.el.id,
            connector: c.index,
            effectInWg: null,
            detail: `this end connects to #${to.elementId}:${to.connector} outside this read`,
            closer: { kind: "default", note: "re-read with the element in scope" },
          },
          st.causedBy,
        );
        return end(s, c.index, { kind: "open-end", elementId: st.el.id, connector: c.index }, [id]);
      }
      case "unresolved": {
        uncoveredPeers.push({
          state: s,
          elementId: st.el.id,
          connector: c.index,
          reason: "unresolved",
        });
        const id = block(
          {
            kind: "open-end",
            elementId: st.el.id,
            connector: c.index,
            effectInWg: null,
            detail: `this end is connected in Revit to an unresolved peer (no End/Curve peer survived filtering)`,
            closer: { kind: "default", note: "inspect this connection in Revit" },
          },
          st.causedBy,
        );
        return end(s, c.index, { kind: "open-end", elementId: st.el.id, connector: c.index }, [id]);
      }
      case "excluded": {
        const to = c.peer.target;
        uncoveredPeers.push({
          state: s,
          elementId: st.el.id,
          connector: c.index,
          reason: "excluded",
          target: to ?? null,
        });
        const id = block(
          {
            kind: "open-end",
            elementId: st.el.id,
            connector: c.index,
            effectInWg: null,
            detail: to
              ? `this end connects to excluded element #${to.elementId}:${to.connector} outside the walkable duct categories`
              : `this end connects to an excluded element outside the walkable duct categories`,
            closer: { kind: "default", note: "inspect this excluded connection in Revit" },
          },
          st.causedBy,
        );
        return end(s, c.index, { kind: "open-end", elementId: st.el.id, connector: c.index }, [id]);
      }
      case "vacant":
        break;
    }
    const effectivePort =
      !classOf(c.classification) && st.cls ? { ...c, classification: st.cls } : c;
    const open = {
      k: connectorKey(st.el.id, c.index),
      id: st.el.id,
      index: c.index,
      cls: classOf(effectivePort.classification),
    };
    const measured = g.near.get(open.k);
    if (joinedPorts.has(open.k)) {
      recordRejoin(s, joinedPorts.get(open.k)!, c.index);
      return;
    }
    if (opts.endRulings?.some((r) => r.end.elementId === st.el.id && r.end.connector === c.index)) {
      capped.push({ elementId: st.el.id, connector: c.index });
      return;
    }
    const rawCandidates = candidatesOf(open, measured, g.byId).filter(
      (candidate) =>
        candidate.toConnector == null ||
        !joinedPorts.has(`${candidate.toElement}:${candidate.toConnector}`),
    );
    const ranked = proposeHeals(
      st.el,
      effectivePort,
      measured,
      g.byId,
      opts.rulings ?? [],
      new Set(joinedPorts.keys()),
    ).filter((p) => p.kind === "join" || !stateOfElement.has(p.to.elementId));
    const foreignOf = (p: HealProposal) =>
      p.kind === "join" ? undefined : opts.owners?.get(p.to.elementId);
    const refused = ranked.find((p) => foreignOf(p));
    const proposal = ranked.find((p) => !foreignOf(p));
    const rejected = (pair: readonly string[]) =>
      opts.rulings?.some((r) => r.verdict === "reject" && r.pair.every((p) => pair.includes(p)));
    const auto = rawCandidates.find(
      (k) =>
        k.kind === "end-to-end" &&
        join.accepts(k) &&
        k.toConnector != null &&
        !k.crossing &&
        !rejected(k.pair),
    );
    const cands = applyConnectorPairRulings(rawCandidates, opts.rulings ?? []);
    const best = cands[0] ?? rawCandidates.find((k) => !rejected(k.pair));
    const crossingCloser = (() => {
      let pick: { k: (typeof rawCandidates)[number]; port: Connector; d: number } | undefined;
      for (const k of rawCandidates) {
        if (!k.crossing || k.toConnector == null || rejected(k.pair)) continue;
        const port = g.byId.get(k.toElement)?.connectors.find((p) => p.index === k.toConnector);
        if (!port || !isVacant(port)) continue;
        const d = Math.hypot(...port.point.map((v, i) => v - c.point[i]!)) * 12;
        if (d <= searchIn && (!pick || d < pick.d)) pick = { k, port, d };
      }
      if (!pick) return {};
      const target = g.byId.get(pick.k.toElement)!;
      const toCls =
        classOf(pick.port.classification) ??
        ("classification" in target ? classOf(target.classification) : null);
      return {
        crossing: {
          toElementId: pick.k.toElement,
          toConnector: pick.port.index,
          distanceIn: pick.d,
          classes: [open.cls ?? "?", toCls ?? "?"] as [string, string],
          pair: pick.k.pair,
        },
      };
    })();
    const externalEligible = (measured?.ports ?? [])
      .filter((p) => !g.byId.has(p.elementId) && join.accepts(p))
      .sort(
        (x, y) => x.gapIn - y.gapIn || x.elementId - y.elementId || x.connector - y.connector,
      )[0];
    const accepted = Boolean(
      proposal && acceptedJoin(proposal.pair, proposal.gapIn, opts.rulings ?? []),
    );
    const cause = subjectKey(best ? "inferred-join" : "open-end", st.el, c.index);
    const sameAuto = proposal && auto?.pair.every((p) => proposal.pair.includes(p));
    const autoShadowedByExternal = Boolean(
      externalEligible && auto && externalEligible.gapIn < auto.gapIn,
    );
    const follow = accepted && !sameAuto ? undefined : autoShadowedByExternal ? undefined : auto;
    if (follow) {
      const targetPort = g.byId
        .get(follow.toElement)!
        .connectors.find((p) => p.index === follow.toConnector)!;
      const gapIn = Math.hypot(...targetPort.point.map((v, i) => v - c.point[i]!)) * 12;
      if (auto === follow) {
        const note = `auto-joined ${g.name(st.el.id)} to ${g.name(follow.toElement)} across ${gapIn.toFixed(3)} in${offsetSummary(follow)}, ${join.note}`;
        autoJoins.push({
          from: [st.el.id, c.index],
          to: [follow.toElement, follow.toConnector!],
          gapIn,
          note,
        });
        joinedPorts.set(open.k, follow.toElement);
        joinedPorts.set(`${follow.toElement}:${follow.toConnector}`, st.el.id);
      }
      return enter(g.byId.get(follow.toElement)!, follow.toConnector!, s, c.index, []);
    }
    if (proposal && (opts.assumeHeals || accepted)) {
      const target = g.byId.get(proposal.to.elementId)!;
      const healCause = accepted ? st.causedBy : (st.causedBy ?? cause);
      heals.push({ proposal, state: s, out: c.index, ...(healCause ? { cause: healCause } : {}) });
      joinedPorts.set(open.k, target.id);
      if (proposal.kind === "tap") {
        return enter(target, undefined, s, c.index, [], healCause, proposal.to.point);
      }
      const targetPort = target.connectors.find((p) => p.index === proposal.to.connector)!;
      joinedPorts.set(`${target.id}:${targetPort.index}`, st.el.id);
      enter(target, targetPort.index, s, c.index, [], healCause);
      const teePeer = peerTarget(targetPort);
      if (proposal.kind === "tee" && teePeer) {
        const across = g.byId.get(teePeer.elementId);
        if (across) enter(across, teePeer.connector, s, c.index, [], healCause);
        else {
          const id = block(
            {
              kind: "open-end",
              elementId: target.id,
              connector: targetPort.index,
              effectInWg: null,
              detail: "the tee continues into an element outside this read",
              closer: { kind: "default", note: "re-read with the occupied connection in scope" },
            },
            healCause,
          );
          end(s, c.index, { kind: "open-end", elementId: target.id, connector: targetPort.index }, [
            id,
          ]);
        }
      }
      return;
    }
    if (refused && !proposal) {
      const foreign = opts.owners!.get(refused.to.elementId)!;
      const owner = foreign.port;
      const landing = g.name(refused.to.elementId);
      const tieDisclosure =
        foreign.tied.length > 1
          ? ` (equidistant tie at ${foreign.hops} hops among ${foreign.tied.map((f) => f.tag || g.name(f.unitId)).join(", ")}; roster order selects ${owner.tag || g.name(owner.unitId)})`
          : "";
      const id = block(
        {
          kind: "open-end",
          elementId: st.el.id,
          connector: c.index,
          effectInWg: null,
          detail: `this end is open; the nearest candidate, ${landing} at ${refused.gapIn.toFixed(3)} in, is on another roster fan's network${tieDisclosure}`,
          closer: {
            kind: "ruling",
            note: `nearest candidate is ${landing} on ${owner.tag || g.name(owner.unitId)}'s network${tieDisclosure}; a ${refused.kind} there would merge streams (Q4); rule in Revit`,
          },
        },
        st.causedBy,
      );
      return end(s, c.index, { kind: "open-end", elementId: st.el.id, connector: c.index }, [id]);
    }
    if (externalEligible && (!best || externalEligible.gapIn < best.gapIn)) {
      const id = block(
        {
          kind: "open-end",
          elementId: st.el.id,
          connector: c.index,
          effectInWg: null,
          detail: `this end faces measured partner #${externalEligible.elementId}:${externalEligible.connector} at ${externalEligible.gapIn.toFixed(3)} in${offsetSummary(externalEligible)}, vacant, opposed, but that element is unavailable outside this read`,
          closer: { kind: "default", note: "re-read with the partner element in scope" },
        },
        st.causedBy,
      );
      return end(s, c.index, { kind: "open-end", elementId: st.el.id, connector: c.index }, [id]);
    }
    if (best) {
      const seg = g.byId.get(best.toElement);
      const at = best.point ?? c.point;
      const port =
        best.toConnector != null
          ? seg?.connectors.find((p) => p.index === best.toConnector)
          : seg?.connectors.reduce((a, b) =>
              Math.hypot(...b.point.map((v, k) => v - at[k]!)) <
              Math.hypot(...a.point.map((v, k) => v - at[k]!))
                ? b
                : a,
            );
      const portPeer = port ? peerTarget(port) : null;
      const cap = portPeer ? g.byId.get(portPeer.elementId) : undefined;
      const capped = cap && !isSegment(cap) && cap.kind === "cap" ? cap : undefined;
      const gapNative = port ? Math.hypot(...port.point.map((v, k) => v - c.point[k]!)) * 12 : null;
      const id = block(
        {
          kind: "inferred-join",
          elementId: st.el.id,
          connector: c.index,
          effectInWg: null,
          detail: capped
            ? `this end faces ${g.name(best.toElement)}, already capped: face gap ${best.gapIn.toFixed(3)} in, connector gap ${gapNative!.toFixed(3)} in`
            : best.toConnector == null
              ? `this end lands on ${g.name(best.toElement)} (its body) at face gap ${best.gapIn.toFixed(3)} in, occupied surface (no vacant port)`
              : `this end's nearest candidate is ${g.name(best.toElement)} at ${gapNative!.toFixed(3)} in${offsetSummary(best)}, ${port && !isVacant(port) ? "occupied" : "vacant"}, ${best.opposed ? "opposed" : "sideways or facing unknown"}; ${join.requirement}`,
          ...(proposal ? { proposal } : {}),
          closer: {
            kind: "heal",
            note: capped
              ? "remove the cap and connect, or rule the pair"
              : "heal the join in Revit, or rule the pair",
            candidate: {
              toElementId: best.toElement,
              toConnector: best.toConnector ?? port?.index ?? null,
              gapIn: best.gapIn,
              pair: best.pair,
            },
            ...crossingCloser,
          },
        },
        st.causedBy,
      );
      return end(s, c.index, { kind: "open-end", elementId: st.el.id, connector: c.index }, [id]);
    }
    const nearest = nearestOf(measured, g, searchIn);
    const id = block(
      {
        kind: "open-end",
        elementId: st.el.id,
        connector: c.index,
        effectInWg: null,
        detail: nearest
          ? `this end is open; nearest candidate ${nearest.label} at ${nearest.gapIn.toFixed(3)} in, ${nearest.state}`
          : `this end is open with nothing within ${searchIn} in`,
        ...(proposal ? { proposal } : {}),
        closer: {
          kind: proposal ? "heal" : "ruling",
          note: proposal
            ? proposal.risk
            : "mark it an intended open end with a drop, or draw the continuation",
          ...crossingCloser,
        },
      },
      st.causedBy,
    );
    end(s, c.index, { kind: "open-end", elementId: st.el.id, connector: c.index }, [id]);
  };

  const start =
    connector == null ? unit.connectors : unit.connectors.filter((c) => c.index === connector);
  states[0]!.cls = classOf(start[0]?.classification);
  for (const c of start) leave(0, c);
  while (queue.length) {
    const s = queue.shift()!;
    for (const c of exits(states[s]!)) leave(s, c);
  }
  return {
    states,
    ends,
    blockers,
    depth,
    rejoins,
    uncoveredPeers,
    autoJoins,
    heals,
    capped,
    ...(searchBoundExceeded ? { searchBoundExceeded } : {}),
  };
}

export function lineage(w: Walk, s: number): number[] {
  const out: number[] = [];
  for (let k = s; k > 0; k = w.states[k]!.parent) out.push(k);
  return out.reverse();
}

export function legsOf(w: Walk, e: End): string[] {
  const chain = lineage(w, e.state);
  return chain.map((s, i) => {
    const st = w.states[s]!;
    const out = i + 1 < chain.length ? w.states[chain[i + 1]!]!.via : e.out;
    return legId(st.el.id, st.in, out);
  });
}

export function terminateMerges(w: Walk, roster: readonly FanPort[] = []): void {
  const first = (e: End) => lineage(w, e.state).find((s) => w.states[s]!.merge);
  const rosterRank = (fan: FanPortRef | null | undefined) => {
    if (!fan) return Number.POSITIVE_INFINITY;
    const idx = roster.findIndex((p) => p.unitId === fan.unitId && p.portIndex === fan.portIndex);
    return idx >= 0 ? idx : Number.POSITIVE_INFINITY;
  };
  const owners = new Map<number, { best: End; depth: number; tied: End[] }>();
  for (const e of w.ends) {
    const at = first(e);
    if (at == null || e.end.kind !== "roster-fan-port" || e.end.elementId === w.states[0]!.el.id)
      continue;
    const d = lineage(w, e.state).length;
    const prior = owners.get(at);
    if (!prior || d < prior.depth) {
      owners.set(at, { best: e, depth: d, tied: [e] });
    } else if (d === prior.depth) {
      const k = e.end.fan ? `${e.end.fan.unitId}:${e.end.fan.portIndex}` : null;
      if (
        k &&
        !prior.tied.some((t) => t.end.fan && `${t.end.fan.unitId}:${t.end.fan.portIndex}` === k)
      ) {
        prior.tied.push(e);
      }
      if (rosterRank(e.end.fan) < rosterRank(prior.best.end.fan)) prior.best = e;
    }
  }
  const named = (st: State): FanPortRef | null =>
    st.mergeOwner ? { unitId: st.mergeOwner.unitId, portIndex: st.mergeOwner.portIndex } : null;
  const seen = new Set<number>();
  w.ends = w.ends.flatMap((e): End[] => {
    const at = first(e);
    if (at == null) return [e];
    if (seen.has(at)) return [];
    seen.add(at);
    const st = w.states[at]!;
    const branch = st.merge === "branch-tap";
    const out = branch ? st.el.connectors.find((c) => c.index !== st.in)?.index : st.via;
    const ownerEntry = owners.get(at);
    const owner = ownerEntry?.best;
    const tiedFromWalk =
      ownerEntry && ownerEntry.tied.length > 1
        ? [...ownerEntry.tied]
            .sort((x, y) => rosterRank(x.end.fan) - rosterRank(y.end.fan))
            .map((t) => t.end.fan)
            .filter((f): f is FanPortRef => f != null)
        : undefined;
    const tiedFromMerge =
      owner == null && st.mergeTiedOwners && st.mergeTiedOwners.length > 1
        ? st.mergeTiedOwners.map((f) => ({ unitId: f.unitId, portIndex: f.portIndex }))
        : undefined;
    const tiedFans = tiedFromWalk ?? tiedFromMerge;
    const directionHint = owner?.end.fan
      ? owner.end.connector === owner.end.fan.portIndex
        ? ("return" as const)
        : ("supply" as const)
      : /supply/i.test(w.states[st.parent]!.cls ?? "") && /return/i.test(st.cls ?? "")
        ? ("supply" as const)
        : undefined;
    return [
      {
        state: branch ? at : st.parent,
        out,
        blockerIds: [],
        ...(directionHint ? { directionHint } : {}),
        ...(owner?.reached ? { reached: owner.reached } : {}),
        end: {
          kind: "joins-other-fan",
          elementId: st.el.id,
          ...(st.in == null ? {} : { connector: st.in }),
          fan: owner?.end.fan ?? named(st),
          ...(tiedFans && tiedFans.length > 1 ? { tiedFans } : {}),
        },
      },
    ];
  });
  w.rejoins = w.rejoins.filter((r) => !lineage(w, r.state).some((s) => w.states[s]!.merge));
  w.uncoveredPeers = w.uncoveredPeers.filter(
    (u) => !lineage(w, u.state).some((s) => w.states[s]!.merge),
  );
}

export function markSiblings(w: Walk, side: Side): void {
  const self = w.states[0]!.el.id;
  const sibling = (e: End) =>
    (e.end.kind === "roster-fan-port" || e.end.kind === "joins-other-fan") &&
    !!e.end.fan &&
    e.end.fan.unitId !== self &&
    e.reached === (side === "return" ? "inlet" : "discharge");
  const shared = new Set<number>();
  for (const e of w.ends) if (!sibling(e)) for (const s of lineage(w, e.state)) shared.add(s);
  w.ends = w.ends.map((e): End => {
    if (!sibling(e)) return e;
    const chain = lineage(w, e.state);
    const k = chain.findLastIndex((s) => shared.has(s));
    const next = chain[k + 1];
    return {
      state: k < 0 ? 0 : chain[k]!,
      out: next == null ? e.out : w.states[next]!.via,
      blockerIds: [],
      end: { ...e.end, kind: "sibling-fan" },
      ...(e.reached ? { reached: e.reached } : {}),
    };
  });
}
