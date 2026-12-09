import { createHash } from "node:crypto";
import { canonicalRouteInput, nativeStepEvidence, type ActionStep } from "@pe/agent-contracts";

/** The digest names native transport evidence. Host-authored result and error fields are excluded. */
export function nativeEvidenceSha(step: ActionStep): string | null {
  const evidence = nativeStepEvidence(step);
  return evidence === null
    ? null
    : createHash("sha256").update(canonicalRouteInput(evidence)).digest("hex");
}
