/**
 * Join candidates for one open connector, read from the snapshot's model health (ducts LEDGER
 * 2026-10-29: C# owns raw physical measurement; TypeScript owns every engineering threshold).
 * The C# producer (`DuctHealth.cs`) measures each open end's neighbourhood within `candidateBoxIn`
 * once, emitting signed axial/lateral offsets and partner vacancy; this module derives geometric
 * predicates (`isOpposed`, `isAligned`, `autoJoinRule`) and applies a person's rulings and air class.
 */
import { DUCTS_DEFAULT_CRITERIA, type DuctsCriteriaLayer } from "@pe/ducts-contract/duct-inputs";
import type { DuctSnapshot } from "../types.ts";

type Node = DuctSnapshot["nodes"][number];
type Segment = DuctSnapshot["segments"][number];
export type Element = Node | Segment;
export type Near = NonNullable<DuctSnapshot["issues"][number]["near"]>;

/** Two outward axes with a cosine at or below minus this are opposed. */
export const OPPOSED_COS = 0.9;
/** The most an aligned partner may sit off the open end's axis, in. */
export const ALIGNED_LATERAL_IN = 0.5;
/** Small negative axial tolerance for aligned ports, in (mirrors former C# axialFt >= -1e-6 ft). */
export const ALIGNED_AXIAL_EPS_IN = 12e-6;

export type Peer = DuctSnapshot["nodes"][number]["connectors"][number]["peer"];
export type PeerRef = NonNullable<Peer["target"]>;

/** Single typed vacancy test: true ONLY when Revit positively confirmed IsConnected == false. */
export const isVacant = (c: { peer: Peer }): boolean => c.peer.kind === "vacant";

/** Resolved walkable element peer ref, or null for vacant / unresolved / excluded connectors. */
export const peerTarget = (c: { peer: Peer }): PeerRef | null =>
  c.peer.kind === "element" ? (c.peer.target ?? null) : null;

/** True when Revit reports the connector connected to an unresolved or excluded (non-walkable) peer. */
export const isUncoveredPeer = (c: { peer: Peer }): boolean =>
  c.peer.kind === "unresolved" || c.peer.kind === "excluded";

export const isOpposed = (facingDot: number | null | undefined): boolean =>
  facingDot != null && facingDot <= -OPPOSED_COS;

export const isAligned = (port: {
  facingDot?: number | null;
  axialIn?: number | null;
  lateralIn?: number | null;
}): boolean =>
  isOpposed(port.facingDot) &&
  port.axialIn != null &&
  port.axialIn >= -ALIGNED_AXIAL_EPS_IN &&
  port.lateralIn != null &&
  port.lateralIn <= ALIGNED_LATERAL_IN;

/** The walk, its explanations and the inbox all evaluate the same measured ports. */
export function autoJoinRule(criteria: DuctsCriteriaLayer = {}, searchedIn?: number | null) {
  const {
    autoJoinGapIn: gap = DUCTS_DEFAULT_CRITERIA.autoJoinGapIn,
    maxLateralOffsetIn: lateral = DUCTS_DEFAULT_CRITERIA.maxLateralOffsetIn,
  } = criteria;
  const ref = `auto-join gap ${gap} in exceeds capture search box ${searchedIn} in`;
  return {
    // A port without a measured lateral offset cannot prove it sits within the limit, so it never auto-joins.
    accepts: (port: Near["ports"][number] | JoinCandidate) =>
      port.partnerVacant &&
      isOpposed(port.facingDot) &&
      port.gapIn <= gap &&
      port.lateralIn != null &&
      port.lateralIn <= lateral,
    note: `default ≤${gap} in, lateral ≤${lateral} in`,
    requirement: `default auto-join requires vacant opposed ports within ${gap} in and lateral offset within ${lateral} in`,
    searchBoundExceeded:
      searchedIn != null && gap > searchedIn
        ? {
            requestedIn: gap,
            searchedIn,
            ref,
            detail: `${ref}; partners beyond ${searchedIn} in were not searched`,
            note: `re-read with candidateBoxIn >= ${gap} in, or lower autoJoinGapIn to <= ${searchedIn} in`,
          }
        : undefined,
  };
}

export const connectorKey = (id: number, index: number) => `${id}:${index}`;
/** An air classification as connectors spell it (`SupplyAir`); null when none or undefined. */
export const classOf = (v: string | null | undefined) => {
  const c = v?.replace(/\s+/g, "");
  return c && !c.startsWith("Undefined") ? c : null;
};
/** A duct's air class: its first classified connector, else its own. */
export const segmentClass = (s: Segment) =>
  s.connectors.map((c) => classOf(c.classification)).find((c) => c != null) ??
  classOf(s.classification);

/** Each open end's neighbourhood by connector key, from the snapshot's `open-end` health records. */
export function nearOf(issues: DuctSnapshot["issues"] | undefined): Map<string, Near> {
  const out = new Map<string, Near>();
  for (const i of issues ?? [])
    if (i.kind === "open-end" && i.connector != null && i.near)
      out.set(connectorKey(i.elementId, i.connector), i.near);
  return out;
}

/**
 * One way an open connector could join. `end-to-end`: another open connector within the
 * candidate box. `collar`: landing on another open connector's mouth. `tap`: landing on a duct's
 * side or an end a cap closes, at `atFt` along it. `pair` is the stable identity a ruling keys on:
 * both connector keys for end-to-end and collar, the connector key and the duct id for a tap.
 */
export interface JoinCandidate {
  from: string;
  toElement: number;
  /** The connector landed on; null for a tap into a duct body. */
  toConnector: number | null;
  kind: "end-to-end" | "collar" | "tap";
  pair: [string, string];
  gapIn: number;
  /** cos between the two outward axes (end-to-end, collar) or the axis and a capped end's normal (tap); null without an axis. */
  facingDot: number | null;
  /** Signed axial offset along self's outward axis, in (positive ahead, negative behind/overlapping); null without an axis or on faces. */
  axialIn: number | null;
  /** Nonnegative perpendicular offset off self's outward axis, in; null without an axis or on faces. */
  lateralIn: number | null;
  /** Physical Revit connector state of the partner port (true when unconnected). */
  partnerVacant: boolean;
  /** Whether the two sides state different air classifications; such a join needs an accept ruling. */
  crossing: boolean;
  /** Derived in TS from `facingDot <= -OPPOSED_COS`. */
  opposed: boolean;
  /** Derived in TS from `isAligned`. */
  aligned: boolean;
  atFt?: number;
  point?: number[];
  /** Set by `applyConnectorPairRulings`: a person accepted it. */
  ruled?: boolean;
}

const pairOf = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a]);
const differ = (a: string | null, b: string | null) => a != null && b != null && a !== b;
const port = (g: ReadonlyMap<number, Element>, id: number, index: number | null | undefined) =>
  index == null ? undefined : g.get(id)?.connectors.find((c) => c.index === index);

/**
 * Join candidates for the open end `from` (air class `cls`) among the measured neighbourhood, in
 * elements the graph holds (a read cannot walk into what it did not read): open connectors in the
 * box, then landings on faces; nearest first. Nothing is joined.
 */
export function candidatesOf(
  from: { k: string; id: number; index: number; cls: string | null },
  near: Near | undefined,
  g: ReadonlyMap<number, Element>,
): JoinCandidate[] {
  const out: JoinCandidate[] = [];
  for (const p of near?.ports ?? []) {
    const c = port(g, p.elementId, p.connector);
    if (!c || !isVacant(c) || !p.partnerVacant || c.point.length !== 3) continue;
    const k = connectorKey(p.elementId, p.connector);
    const [a, b] =
      from.id < p.elementId || (from.id === p.elementId && from.index < p.connector)
        ? [from.k, k]
        : [k, from.k];
    out.push({
      from: from.k,
      toElement: p.elementId,
      toConnector: p.connector,
      kind: "end-to-end",
      pair: [a, b],
      gapIn: p.gapIn,
      facingDot: p.facingDot ?? null,
      axialIn: p.axialIn ?? null,
      lateralIn: p.lateralIn ?? null,
      partnerVacant: p.partnerVacant,
      crossing: differ(from.cls, classOf(c.classification)),
      opposed: isOpposed(p.facingDot),
      aligned: isAligned(p),
    });
  }
  for (const f of near?.faces ?? []) {
    const target = g.get(f.elementId);
    if (!target) continue;
    if (f.kind === "collar") {
      const c = port(g, f.elementId, f.connector);
      if (!c) continue;
      out.push({
        from: from.k,
        toElement: f.elementId,
        toConnector: f.connector!,
        kind: "collar",
        pair: pairOf(from.k, connectorKey(f.elementId, f.connector!)),
        gapIn: f.gapIn,
        facingDot: f.facingDot ?? null,
        axialIn: null,
        lateralIn: null,
        partnerVacant: isVacant(c),
        crossing: differ(from.cls, classOf(c.classification)),
        opposed: isOpposed(f.facingDot),
        aligned: false,
      });
      continue;
    }
    if (!("polyline" in target)) continue;
    out.push({
      from: from.k,
      toElement: f.elementId,
      toConnector: null,
      kind: "tap",
      pair: [from.k, String(f.elementId)],
      gapIn: f.gapIn,
      facingDot: f.facingDot ?? null,
      axialIn: null,
      lateralIn: null,
      partnerVacant: false,
      crossing: differ(from.cls, segmentClass(target)),
      opposed: isOpposed(f.facingDot),
      aligned: false,
      atFt: f.atFt ?? undefined,
      point: f.point ?? undefined,
    });
  }
  return out.sort(
    (x, y) =>
      Math.abs(x.gapIn) - Math.abs(y.gapIn) || x.pair.join("|").localeCompare(y.pair.join("|")),
  );
}

/** A person's ruling on a connector pair (end-to-end, collar) or a connector-and-duct pair (tap). */
export interface ConnectorPairRuling {
  pair: readonly [string, string];
  verdict: "accept" | "reject";
}

/**
 * Rulings over candidates: a rejected pair is dropped; an accepted pair is `ruled` and moves to
 * the front (an accept also joins across classifications); an unruled crossing candidate is
 * dropped, since ends of different classifications never join silently.
 */
export function applyConnectorPairRulings(
  cands: readonly JoinCandidate[],
  rulings: readonly ConnectorPairRuling[],
): JoinCandidate[] {
  const verdict = new Map(rulings.map((r) => [pairOf(r.pair[0], r.pair[1]).join("|"), r.verdict]));
  const kept = cands.flatMap((c) => {
    const v = verdict.get(pairOf(c.pair[0], c.pair[1]).join("|"));
    if (v === "reject") return [];
    if (v === "accept") return [{ ...c, ruled: true }];
    return c.crossing ? [] : [c];
  });
  return [...kept.filter((c) => c.ruled), ...kept.filter((c) => !c.ruled)];
}
