// The capture as the converged store keeps it: Boundary 3 ("C# measures, TS decides").
//
// A product capture today (`ducts.snapshot.walk`) mixes three things in one byte string:
//   1. model content: geometry, sizes, joints, and the raw physics of each nearby open port;
//   2. session facts: when it was read and how long the read took (`document.readAt`, `elapsedMs`);
//   3. policy: `opposed` / `aligned` / `autoJoin` booleans C# stamped under the read's 3 in criterion.
// The store keeps (1) as one content object, (2) as a separate sighting object, and drops (3): every
// near port carries signed `axialIn` / `lateralIn` and the partner's vacancy instead, and the booleans are
// recomputed in TS (`decide.ts`) under whatever criterion a line runs.
//
// `rehydrate` rebuilds the legacy byte string from content + sighting + the read's own criterion. The proof
// checks it is canonical-hash identical to the original capture, i.e. dropping the booleans lost nothing and
// the Track 4 handoff (which pins the capture hash) stays valid for C# `ApplyHandoff.cs`.
import { axisOf, measurePair } from "../../fans-pod/engine/src/measure.ts";
import { OPPOSED_COS, ALIGNED_LATERAL_IN } from "./decide.ts";

type V3 = number[];
interface Conn { index: number; point: V3; facing?: V3; connectedTo?: { elementId: number; connector: number } | null; [k: string]: unknown }
interface El { id: number; connectors: Conn[]; point?: V3; polyline?: V3[]; [k: string]: unknown }
interface LegacyNearPort { elementId: number; connector: number; gapIn: number; facingDot: number | null; opposed: boolean; aligned: boolean; autoJoin: boolean }
export interface RawNearPort {
  elementId: number;
  connector: number;
  /** Unsigned distance between the two connector origins, inches (C# measured). */
  gapIn: number;
  /** Cosine between the two outward axes (C# measured). */
  facingDot: number | null;
  /** Signed distance along this end's outward axis; negative means the partner sits BEHIND this end's face. */
  axialIn: number | null;
  /** Distance off this end's axis. */
  lateralIn: number | null;
  /** Partner port vacancy as observed; null when the partner element is outside the read. */
  partnerVacant: boolean | null;
}
export interface Capture {
  document: { title: string; readAt?: string; elapsedMs?: number; [k: string]: unknown };
  nodes: El[];
  segments: El[];
  issues: { kind: string; elementId: number; connector: number; near?: { ports: (LegacyNearPort | RawNearPort)[]; [k: string]: unknown } | null; [k: string]: unknown }[];
  tolerances?: { candidateBoxIn?: number; autoJoinGapIn?: number } | null;
  [k: string]: unknown;
}
export interface Sighting {
  schema: "pe.converged.sighting/1";
  content: string; // "sha256:<content hash>"
  readAt: string;
  elapsedMs: number;
  who: string;
  opening: string;
}

const round = (x: number | null, d = 1e9) => (x == null ? null : Math.round(x * d) / d);

/** Split a product capture into Boundary-3 model content and the session facts of this one read. */
export function splitCapture(legacy: Capture) {
  const els = new Map([...legacy.nodes, ...legacy.segments].map((e) => [e.id, e] as const));
  const content = structuredClone(legacy);
  const { readAt, elapsedMs, ...doc } = content.document;
  content.document = doc as Capture["document"];
  const policyFlagsDropped: string[] = [];
  for (const issue of content.issues) {
    if (!issue.near) continue;
    const self = els.get(issue.elementId);
    const port = self?.connectors.find((c) => c.index === issue.connector);
    issue.near.ports = (issue.near.ports as LegacyNearPort[]).map((p) => {
      const other = els.get(p.elementId);
      const c = other?.connectors.find((x) => x.index === p.connector);
      // Stand-in for the C# measurer on Linux: the Pod's line-for-line port of DuctHealth.Near.
      const m = self && port && other && c ? measurePair(self as never, port as never, other as never, c as never, 0) : null;
      if (!m && self && port && axisOf(self as never, port as never) == null) throw new Error(`no axis for ${issue.elementId}:${issue.connector}`);
      policyFlagsDropped.push(`${issue.elementId}:${issue.connector}->${p.elementId}:${p.connector}`);
      return {
        elementId: p.elementId,
        connector: p.connector,
        gapIn: p.gapIn,
        facingDot: p.facingDot,
        axialIn: m ? round(m.axialIn) : null,
        lateralIn: m ? round(m.lateralIn) : null,
        partnerVacant: c ? !c.connectedTo : null,
      } satisfies RawNearPort;
    });
  }
  return {
    content: { schema: "pe.converged.capture-content/1" as const, capture: content },
    session: { readAt: readAt as string, elapsedMs: elapsedMs as number },
    policyFlagsDropped,
  };
}

/** Rebuild the legacy product capture from content + one sighting + the read's own criterion. */
export function rehydrate(content: { capture: Capture }, sighting: Pick<Sighting, "readAt" | "elapsedMs">) {
  const cap = structuredClone(content.capture);
  const readGap = cap.tolerances?.autoJoinGapIn;
  if (readGap == null) throw new Error("capture states no read criterion (tolerances.autoJoinGapIn)");
  const { title, ...rest } = cap.document;
  cap.document = { title, readAt: sighting.readAt, elapsedMs: sighting.elapsedMs, ...rest };
  for (const issue of cap.issues) {
    if (!issue.near) continue;
    issue.near.ports = (issue.near.ports as RawNearPort[]).map((p) => {
      const opposed = p.facingDot != null && p.facingDot <= -OPPOSED_COS;
      const aligned = opposed && p.axialIn != null && p.lateralIn != null && p.axialIn >= -12e-6 && p.lateralIn <= ALIGNED_LATERAL_IN;
      if (p.partnerVacant == null && opposed && p.gapIn <= readGap)
        throw new Error(`cannot rehydrate ${p.elementId}:${p.connector}: partner outside the read and within ${readGap} in`);
      const autoJoin = p.partnerVacant !== false && opposed && p.gapIn <= readGap;
      return { elementId: p.elementId, connector: p.connector, gapIn: p.gapIn, facingDot: p.facingDot, opposed, aligned, autoJoin };
    });
  }
  return cap;
}
