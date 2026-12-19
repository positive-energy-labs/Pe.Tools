/**
 * The per-side walk (MAP step 3, W0-A's binding rules): BFS over connectors from one fan
 * connector. Stops at any roster unit (nothing credited from it), a terminal, an open end, or
 * equipment that is not a 2-port inline part. Inferred joins only to vacant opposed ports.
 * Revit direction never chooses an edge; class changes mark stream merges. R-Q4 (kaitpw
 * 2026-10-28): a tap entered from its branch is a merge only when its landing is on another roster
 * fan's network (`foreignOwners`); on this fan's own or an unowned duct it is a split, walked on
 * through the landing duct in both directions. An open end's neighbourhood is C#'s model health
 * (`snapshot.issues`, ducts LEDGER 2026-10-29): the walk reads it and decides, never measures.
 */
import { DUCTS_DEFAULT_CRITERIA } from "@pe/ducts-contract/duct-inputs";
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
  isAutoJoinPort,
  isVacant,
  nearOf,
  peerTarget,
  type ConnectorPairRuling,
  type Element,
  type Near,
} from "../../kernel/inferred-joins.ts";
import type { Blocker, EndRuling, FanPortRef, HealProposal, PathEnd, Side } from "./types.ts";
import { proposeHeals, rulingFor } from "./heal.ts";
import { elementLabeler } from "../../element-label.ts";
import { elementSubject } from "../../work-subject.ts";

type Connector = Element["connectors"][number];

export interface Graph {
  /** Immutable canonical capture this graph was derived from (used for WeakMap flood memoization). */
  capture: Capture<CalcSnapshot>;
  all: readonly Element[];
  byId: ReadonlyMap<number, Element>;
  /** Each open end's neighbourhood, measured by C# (model health, ducts LEDGER 2026-10-29). */
  near: ReadonlyMap<string, Near>;
  /** The spatial search bound the neighbourhood was measured under (`snapshot.tolerances.candidateBoxIn`), in. */
  candidateBoxIn: number | null;
  /** `elementLabeler`: every finding names elements this way, never by id (Manual D #5 defect 7). */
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

/**
 * C#'s inline parts (ruling 2026-10-29: a damper dropped inside a duct, touching nothing, is on the
 * path and its drop counts) wired in series at the host's nearer end: whatever that end met now
 * meets the part, and the part's other port meets the host. Real ids only, so every leg names an
 * element the person can select; the host still prices its whole length. An open nearer end hands
 * its measured neighbourhood to the part's outer port, which is now the open end. Inputs are never
 * mutated (the touched elements are copied).
 * ponytail: a tap on the host between the part and that end is priced as if past the part; split
 * the host at `atFt` if a model ever puts a branch there.
 */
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
    // Ports come first-point-facing first: at the first end the part's first port meets what that end met.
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

/** One element entered once. The root (the fan) is state 0 and never a leg. */
interface State {
  el: Element;
  in: number | undefined;
  parent: number;
  /** The parent's connector this state was reached by. */
  via: number | undefined;
  depth: number;
  cls: string | null;
  blockerIds: string[];
  merge?: "class-change" | "branch-tap";
  /** The roster fan whose network a branch-tap merge lands on (R-Q4); names the end when nothing beyond does. */
  mergeOwner?: FanPort;
  /** All foreign fans tied at the minimum hop distance on a branch-tap merge (disclosed when > 1). */
  mergeTiedOwners?: readonly FanPort[];
  /** Entry point on a duct body reached through a proposed tap (R-Q4 split): `in` is undefined. */
  at?: number[];
  /** R-B: set on every state first reached through an assumed heal; inherited by its children. */
  causedBy?: string;
}

/** One cycle cut where a branch arrived at an already-entered element (or a join taken from the other end). */
export interface LoopRejoin {
  state: number;
  elementId: number;
  viaLeg: string;
  members: readonly number[];
}

/** One connector encountered during the walk whose physical peer was unresolved or excluded. */
export interface WalkUncoveredPeer {
  state: number;
  elementId: number;
  connector: number;
  reason: "unresolved" | "excluded";
  target?: { elementId: number; connector: number } | null;
}

/** Foreign network ownership for one element, preserving explicit roster tie order and disclosing equidistant ties. */
export interface ForeignOwner {
  port: FanPort;
  tied: readonly FanPort[];
  hops: number;
}

/** A path end: legs are the ancestors of `state` (root excluded), the last leaving by `out`. */
export interface End {
  state: number;
  out: number | undefined;
  end: PathEnd;
  blockerIds: string[];
  directionHint?: "supply" | "return";
  /** Which port of the named fan the walk arrived at (R-SIB decides siblings from it). */
  reached?: "inlet" | "discharge";
}

export interface Walk {
  states: State[];
  ends: End[];
  blockers: Map<string, Blocker>;
  /** Element id -> hop depth, stop elements included (a fan or equipment the walk ended at). */
  depth: Map<number, number>;
  /** Cycle cuts encountered during the walk; each names the cut leg and sorted cycle members. */
  rejoins: LoopRejoin[];
  /** Unresolved or excluded physical peers encountered on walked connectors. */
  uncoveredPeers: WalkUncoveredPeer[];
  autoJoins: {
    from: readonly [number, number];
    to: readonly [number, number];
    gapIn: number;
    note: string;
  }[];
  /** `cause`: the known pass's blocker id at the healed end, when the heal is assumed rather than ruled (R-B). */
  heals: { proposal: HealProposal; state: number; out: number; cause?: string }[];
  /** Open ends a person ruled capped (R-CAP): neither ends nor blockers. */
  capped: { elementId: number; connector: number }[];
  /** Set when the resolved `autoJoinGapIn` criterion exceeds C#'s captured `candidateBoxIn` search bound. */
  searchBoundExceeded?: { requestedIn: number; searchedIn: number };
}

export interface WalkOptions {
  roster: readonly FanPort[];
  rulings?: readonly ConnectorPairRuling[];
  endRulings?: readonly EndRuling[];
  assumeHeals?: boolean;
  /** Elements on another roster fan's network (`foreignOwners`); a tee or tap may not land on one (R-A). */
  owners?: ReadonlyMap<number, ForeignOwner>;
  /** Resolved auto-join gap threshold, in (owned by TypeScript criteria, never baked into C# capture). */
  autoJoinGapIn?: number;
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

/**
 * R-A (kaitpw 2026-10-28): every element reachable from another roster fan's ports through
 * connected connectors, and not from `unit`'s own, keyed to the roster fan the fewest hops away
 * (an ERV ducted into a fan coil's return shares its component; the nearer fan names the duct),
 * ties broken by explicit roster order and disclosed in `tied`. Per-unit floods are memoized on
 * the immutable `Capture`.
 */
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
    if (own.has(id)) continue; // shares this fan's network; a landing there is not a merge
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

/** The roster entry a walk reached at `connector` of unit `unitId`: the port, else its inlet, else the first. */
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

/** Which roster port of `unitId` `connector` is: its discharge (the roster port), its inlet, or neither. */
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

/** Nearest measured neighbour of an open end, occupied or vacant, port or duct body, including partners outside this read. */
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
        label: `element ${p.elementId}:${p.connector} (outside this read)`,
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

/** Walk from `connector` of `unit` outward. */
/**
 * A blocker keyed once by kind, element and connector. Slice 5: it names its element by the codec's
 * UniqueId SubjectRef, minted here where the walk knows it; consumers never key it by ElementId.
 */
export const mintBlocker = (g: Graph, b: Omit<Blocker, "id">, causedBy?: string): Blocker => {
  const element = g.byId.get(b.elementId);
  return {
    id: `${b.kind}:${b.elementId}${b.connector == null ? "" : `:${b.connector}`}`,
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
  // The read's candidate box (C# search bound); a read without health measured no neighbourhood.
  const searchIn = g.candidateBoxIn ?? 0;
  const autoJoinGapIn = opts.autoJoinGapIn ?? DUCTS_DEFAULT_CRITERIA.autoJoinGapIn;
  const searchBoundExceeded =
    g.candidateBoxIn != null && autoJoinGapIn > g.candidateBoxIn
      ? { requestedIn: autoJoinGapIn, searchedIn: g.candidateBoxIn }
      : undefined;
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
  // Connector-index order (guaranteed by Capture) is a repeatable display tie-break, not physics;
  // any loop cut records a LoopRejoin and raises CoverageGap{kind:"loop"} so required ESP stays incomplete.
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
      return; // sealed: no air leaves by a cap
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
    // R-Q4: the landing (the tap's other port) decides; own or unowned is a split, walked on.
    const otherConnector = branchTap ? e.connectors.find((x) => x.index !== ci) : undefined;
    const landing = otherConnector ? peerTarget(otherConnector)?.elementId : undefined;
    const mergeForeign = landing == null ? undefined : opts.owners?.get(landing);
    const mergeOwner = mergeForeign?.port;
    const mergeTiedOwners =
      mergeForeign && mergeForeign.tied.length > 1 ? mergeForeign.tied : undefined;
    const terminal = !isSegment(e) && e.kind === "terminal";
    // Not a re-detection of C#'s air-type-change (ruling 2026-10-29): the class carried along this
    // path (inherited through unclassified parts) decides where this fan's stream ends, a calc call.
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
        if (to) {
          const target = g.byId.get(to.elementId);
          if (target) return enter(target, to.connector, s, c.index, []);
          const id = block(
            {
              kind: "open-end",
              elementId: st.el.id,
              connector: c.index,
              effectInWg: null,
              detail: `this end connects to element ${to.elementId}:${to.connector} outside this read`,
              closer: { kind: "default", note: "re-read with the element in scope" },
            },
            st.causedBy,
          );
          return end(s, c.index, { kind: "open-end", elementId: st.el.id, connector: c.index }, [
            id,
          ]);
        }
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
            detail: `this end is connected in Revit to an unresolved peer (missing target reference)`,
            closer: { kind: "default", note: "inspect this connection in Revit" },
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
              ? `this end connects to excluded element ${to.elementId}:${to.connector} outside the walkable duct categories`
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
    // The far side of a join already taken from the other end (a walked pair, R-FACE) closes a loop.
    if (joinedPorts.has(open.k)) {
      recordRejoin(s, joinedPorts.get(open.k)!, c.index);
      return;
    }
    // R-CAP: a person ruled this open end capped; it is neither an end nor a blocker.
    if (opts.endRulings?.some((r) => r.end.elementId === st.el.id && r.end.connector === c.index)) {
      capped.push({ elementId: st.el.id, connector: c.index });
      return;
    }
    const rawCandidates = candidatesOf(open, measured, g.byId).filter(
      (candidate) =>
        candidate.toConnector == null ||
        !joinedPorts.has(`${candidate.toElement}:${candidate.toConnector}`),
    );
    // R-FACE (kaitpw 2026-10-28): a vacant port on a walked element may still be joined (two stubs
    // of one run reached from both sides); a tap or tee onto a walked element would loop back
    // onto this fan's own feeder, so those stay excluded.
    const ranked = proposeHeals(
      st.el,
      effectivePort,
      measured,
      g.byId,
      opts.rulings ?? [],
      new Set(joinedPorts.keys()),
    ).filter((p) => p.kind === "join" || !stateOfElement.has(p.to.elementId));
    // R-A: a tee or tap onto another roster fan's network would merge streams (Q4); a join to a
    // vacant port stays allowed whoever owns it (it may be this fan's own broken run).
    const foreignOf = (p: HealProposal) =>
      p.kind === "join" ? undefined : opts.owners?.get(p.to.elementId);
    const refused = ranked.find((p) => foreignOf(p));
    const proposal = ranked.find((p) => !foreignOf(p));
    const rejected = (pair: readonly string[]) =>
      opts.rulings?.some((r) => r.verdict === "reject" && r.pair.every((p) => pair.includes(p)));
    // Decide auto-join in TypeScript from C#'s raw physical measurements and the resolved criterion.
    const auto = rawCandidates.find(
      (k) =>
        k.kind === "end-to-end" &&
        isAutoJoinPort(k, autoJoinGapIn) &&
        k.toConnector != null &&
        !k.crossing &&
        !rejected(k.pair),
    );
    const cands = applyConnectorPairRulings(rawCandidates, opts.rulings ?? []);
    const best = cands[0] ?? rawCandidates.find((k) => !rejected(k.pair));
    // A vacant facing port of another air class is never joined silently; surface the nearest one
    // so the person can choose it over the same-class candidate (accept ruling on its pair).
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
    // A measured partner outside the walked graph (e.g. inside C#'s 36 in health radius but past the
    // 18 in walk candidate half-box) cannot be entered; if it is closer than any in-graph auto-join,
    // do not silently skip over it — report it as unavailable and preserve the hold below.
    const externalEligible = (measured?.ports ?? [])
      .filter((p) => !g.byId.has(p.elementId) && isAutoJoinPort(p, autoJoinGapIn))
      .sort(
        (x, y) => x.gapIn - y.gapIn || x.elementId - y.elementId || x.connector - y.connector,
      )[0];
    const accepted = proposal && rulingFor(proposal.pair, opts.rulings ?? []) === "accept";
    // R-B: the blocker the known pass raises at this end, which an assumed heal's consequences cite.
    const cause = `${best ? "inferred-join" : "open-end"}:${st.el.id}:${c.index}`;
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
        const note = `auto-joined ${g.name(st.el.id)} to ${g.name(follow.toElement)} across ${gapIn.toFixed(3)} in${offsetSummary(follow)}, default \u2264${autoJoinGapIn} in`;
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
        // R-Q4: R-A refused foreign landings above, so this tap lands on this fan's own or an
        // unowned duct: a split, entered at the landing point and walked on in both directions.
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
      // R-A: the nearest heal lands on another fan's network; the end stays open in both passes.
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
          detail: `this end faces measured partner element ${externalEligible.elementId}:${externalEligible.connector} at ${externalEligible.gapIn.toFixed(3)} in${offsetSummary(externalEligible)}, vacant, opposed, but that element is unavailable outside this read`,
          closer: { kind: "default", note: "re-read with the partner element in scope" },
        },
        st.causedBy,
      );
      return end(s, c.index, { kind: "open-end", elementId: st.el.id, connector: c.index }, [id]);
    }
    if (best) {
      // The target is occupied (a capped end) or a duct side: never healed silently (W0-A rule 2).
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
              : `this end's nearest candidate is ${g.name(best.toElement)} at ${gapNative!.toFixed(3)} in${offsetSummary(best)}, ${port && !isVacant(port) ? "occupied" : "vacant"}, ${best.opposed ? "opposed" : "sideways or facing unknown"}; default auto-join requires vacant opposed ports within ${autoJoinGapIn} in`,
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

/** Ancestor states of `s`, root first, root excluded. */
export function lineage(w: Walk, s: number): number[] {
  const out: number[] = [];
  for (let k = s; k > 0; k = w.states[k]!.parent) out.push(k);
  return out.reverse();
}

/** Leg ids along an end's path, in walk order. */
export function legsOf(w: Walk, e: End): string[] {
  const chain = lineage(w, e.state);
  return chain.map((s, i) => {
    const st = w.states[s]!;
    const out = i + 1 < chain.length ? w.states[chain[i + 1]!]!.via : e.out;
    return legId(st.el.id, st.in, out);
  });
}

/**
 * A fan's air ends where it merges into another stream. Look beyond the merge only to name
 * its receiving roster fan; downstream legs and blockers do not belong to this sheet.
 */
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
    // Branch tap itself is the last owned leg. At a class change, stop before the other stream.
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
  // Everything past a merge state belongs to another fan's network and was truncated above;
  // never let another fan's loop or uncovered peer hold this fan's claim.
  w.rejoins = w.rejoins.filter((r) => !lineage(w, r.state).some((s) => w.states[s]!.merge));
  w.uncoveredPeers = w.uncoveredPeers.filter(
    (u) => !lineage(w, u.state).some((s) => w.states[s]!.merge),
  );
}

/**
 * R-SIB (kaitpw/counsel 2026-10-28), ordinary fans only: a named roster fan reached at its inlet
 * on this fan's return side, or at its discharge on its supply side, shares the trunk; its draw
 * or feed is not this fan's path. The end becomes `sibling-fan`, cut back to the junction (the
 * last element some other end of this side also passes), carrying nothing and blocking nothing.
 * A fan reached at its discharge on the return side stays an inflow source (A-INFLOW).
 */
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
