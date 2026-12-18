// TS owns every rule over raw physics (Boundary 3). C# hands over numbers; nothing here is a C# constant on the wire.
import type { Capture, RawNearPort } from "./capture.ts";

/** Facing cosine at or below -0.9 counts as opposed. Same value as DuctHealth.cs; used here to rebuild legacy flags. */
export const OPPOSED_COS = 0.9;
/** An opposed pair within 0.5 in of one axis, partner not behind the face, counts as aligned. */
export const ALIGNED_LATERAL_IN = 0.5;

export interface PairDecision {
  end: string;
  partner: string;
  gapIn: number;
  axialIn: number | null;
  lateralIn: number | null;
  criterionIn: number;
  joinsInCalc: boolean;
  warnings: { kind: "overlap" | "off-axis"; text: string }[];
}

/** How a line's criterion treats one captured end/partner pair, from raw physics only. */
export function decidePair(
  content: { capture: Capture },
  end: { elementId: number; connector: number },
  partner: { elementId: number; connector: number },
  criterionIn: number,
): PairDecision {
  const issue = content.capture.issues.find((i) => i.kind === "open-end" && i.elementId === end.elementId && i.connector === end.connector);
  const p = issue?.near?.ports.find((x) => x.elementId === partner.elementId && x.connector === partner.connector) as RawNearPort | undefined;
  if (!p) throw new Error(`capture has no raw measurement for ${end.elementId}:${end.connector} -> ${partner.elementId}:${partner.connector}`);
  const opposed = p.facingDot != null && p.facingDot <= -OPPOSED_COS;
  const joinsInCalc = p.partnerVacant !== false && opposed && p.gapIn <= criterionIn;
  const warnings: PairDecision["warnings"] = [];
  if (joinsInCalc && p.axialIn != null && p.axialIn < 0)
    warnings.push({
      kind: "overlap",
      text: `The ${criterionIn} in criterion treats this pair as joined, but the partner port sits ${Math.abs(p.axialIn).toFixed(3)} in BEHIND this end's face (axial ${p.axialIn.toFixed(3)} in): the parts overlap. The ${p.gapIn.toFixed(3)} in distance is not a gap.`,
    });
  if (joinsInCalc && p.lateralIn != null && p.lateralIn > ALIGNED_LATERAL_IN)
    warnings.push({ kind: "off-axis", text: `The partner is ${p.lateralIn.toFixed(3)} in off this end's axis; Revit's healer refuses joins past 1/16 in.` });
  return {
    end: `${end.elementId}:${end.connector}`,
    partner: `${partner.elementId}:${partner.connector}`,
    gapIn: p.gapIn,
    axialIn: p.axialIn,
    lateralIn: p.lateralIn,
    criterionIn,
    joinsInCalc,
    warnings,
  };
}
