import { DUCTS_DEFAULT_CRITERIA, type DuctsCriteriaLayer } from "@pe/ducts-contract/duct-inputs";
import type { DuctSnapshot } from "../types.ts";

type Node = DuctSnapshot["nodes"][number];
type Segment = DuctSnapshot["segments"][number];
export type Element = Node | Segment;
export type Near = NonNullable<DuctSnapshot["issues"][number]["near"]>;

export const OPPOSED_COS = 0.9;
export const ALIGNED_LATERAL_IN = 0.5;
export const ALIGNED_AXIAL_EPS_IN = 12e-6;
export const MAX_RULED_JOIN_GAP_IN = 6;

export type Peer = DuctSnapshot["nodes"][number]["connectors"][number]["peer"];
export type PeerRef = NonNullable<Peer["target"]>;

export const isVacant = (c: { peer: Peer }): boolean => c.peer.kind === "vacant";

export const peerTarget = (c: { peer: Peer }): PeerRef | null =>
  c.peer.kind === "element" ? (c.peer.target ?? null) : null;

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

export function autoJoinRule(criteria: DuctsCriteriaLayer = {}, searchedIn?: number | null) {
  const { autoJoinGapIn: gap = DUCTS_DEFAULT_CRITERIA.autoJoinGapIn } = criteria;
  const ref = `auto-join gap ${gap} in exceeds capture search box ${searchedIn} in`;
  return {
    accepts: (port: Near["ports"][number] | JoinCandidate) =>
      port.partnerVacant && isOpposed(port.facingDot) && port.gapIn <= gap,
    note: `default ≤${gap} in`,
    requirement: `default auto-join requires vacant opposed ports within ${gap} in`,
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
export const classOf = (v: string | null | undefined) => {
  const c = v?.replace(/\s+/g, "");
  return c && !c.startsWith("Undefined") ? c : null;
};
export const segmentClass = (s: Segment) =>
  s.connectors.map((c) => classOf(c.classification)).find((c) => c != null) ??
  classOf(s.classification);

export function nearOf(issues: DuctSnapshot["issues"] | undefined): Map<string, Near> {
  const out = new Map<string, Near>();
  for (const i of issues ?? [])
    if (i.kind === "open-end" && i.connector != null && i.near)
      out.set(connectorKey(i.elementId, i.connector), i.near);
  return out;
}

export interface JoinCandidate {
  from: string;
  toElement: number;
  toConnector: number | null;
  kind: "end-to-end" | "collar" | "tap";
  pair: [string, string];
  gapIn: number;
  facingDot: number | null;
  axialIn: number | null;
  lateralIn: number | null;
  partnerVacant: boolean;
  crossing: boolean;
  opposed: boolean;
  atFt?: number;
  point?: number[];
  ruled?: boolean;
}

const pairOf = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a]);
const differ = (a: string | null, b: string | null) => a != null && b != null && a !== b;
const port = (g: ReadonlyMap<number, Element>, id: number, index: number | null | undefined) =>
  index == null ? undefined : g.get(id)?.connectors.find((c) => c.index === index);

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
      atFt: f.atFt ?? undefined,
      point: f.point ?? undefined,
    });
  }
  return out.sort(
    (x, y) =>
      Math.abs(x.gapIn) - Math.abs(y.gapIn) || x.pair.join("|").localeCompare(y.pair.join("|")),
  );
}

export interface ConnectorPairRuling {
  pair: readonly [string, string];
  verdict: "accept" | "reject";
}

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
