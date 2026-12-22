import type { CoverageGap } from "@pe/ducts-contract/fans/fans-inputs";
import type { DuctSnapshot } from "../types.ts";

type UncoveredPeer = {
  ref: { elementId: number; connector: number };
  reason: "read-failed" | "unresolved" | "excluded";
};
type Source = "walk" | "reach";
export type SourceCoverage =
  | { kind: "read"; source: Source; peers: readonly UncoveredPeer[] }
  | {
      kind: "lost";
      source: Source | "snapshot";
      reason: "absent" | "truncated" | "incomplete" | "peer" | "seed" | "unplaced";
      elementId: number | null;
      ref: string;
    };
export type Coverage = readonly SourceCoverage[];

declare const WHOLE: unique symbol;
export type WholeCoverage = readonly Extract<SourceCoverage, { kind: "read" }>[] & {
  readonly [WHOLE]: true;
};
const isWhole = (c: Coverage): c is WholeCoverage =>
  c.length > 0 && c.every((s) => s.kind === "read");
export const wholeCoverage = (c: Coverage): WholeCoverage | null => (isWhole(c) ? c : null);

export type CoverageEvidence = Pick<DuctSnapshot, "nodes" | "segments"> &
  Partial<Pick<DuctSnapshot, "walk" | "reach">>;

export function coverageOf(snapshot: CoverageEvidence, walked: ReadonlySet<number>): Coverage {
  const held = new Set([...snapshot.nodes, ...snapshot.segments].map((e) => e.id));
  const lost = (
    source: Source | "snapshot",
    reason: Extract<SourceCoverage, { kind: "lost" }>["reason"],
    elementId: number | null,
    ref: string,
  ): SourceCoverage => ({ kind: "lost", source, reason, elementId, ref });
  const peerRefLabel = (u: UncoveredPeer) =>
    u.reason === "read-failed"
      ? `${u.ref.elementId}:${u.ref.connector}`
      : `${u.ref.elementId}:${u.ref.connector} (${u.reason})`;
  const source = (
    name: Source,
    peers: readonly UncoveredPeer[] | undefined,
    failed: "truncated" | "incomplete" | null,
  ): SourceCoverage[] => {
    if (!Array.isArray(peers))
      return [lost(name, "absent", null, `the native ${name} lists no uncovered peers`)];
    const entries = peers.flatMap((u) => {
      const p = u.ref;
      return p.connector < 0
        ? [
            p.elementId < 0
              ? lost(name, "absent", null, "a merged read carried no walk and no reach")
              : lost(name, "seed", null, `system ${p.elementId} seed read failed`),
          ]
        : walked.has(p.elementId)
          ? [lost(name, "peer", p.elementId, peerRefLabel(u))]
          : held.has(p.elementId)
            ? []
            : [lost(name, "unplaced", null, `${peerRefLabel(u)} is on no element this read holds`)];
    });
    if (failed === "truncated" || (failed && peers.length === 0))
      entries.push(lost(name, failed, null, `the native ${name} is ${failed}`));
    return entries.length ? entries : [{ kind: "read", source: name, peers }];
  };
  const { walk, reach } = snapshot;
  if (walk == null && reach == null)
    return [
      lost(
        "snapshot",
        "absent",
        null,
        "coverage unread: the snapshot carries no walk and no reach",
      ),
    ];
  return [
    ...(walk == null
      ? []
      : source("walk", walk.uncoveredPeers, walk.truncated === false ? null : "truncated")),
    ...(reach == null
      ? []
      : source("reach", reach.uncoveredPeers, reach.complete ? null : "incomplete")),
  ];
}

export const coverageGaps = (c: Coverage): CoverageGap[] =>
  c.flatMap((s) =>
    s.kind === "lost"
      ? [
          {
            kind: s.reason === "truncated" ? "budget" : "native-peer",
            elementId: s.elementId,
            ref: s.ref,
          },
        ]
      : [],
  );
