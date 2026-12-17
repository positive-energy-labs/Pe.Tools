/**
 * Honest recalculation & freshness assessment over stamped `Publication.inputs.work` (J7).
 *
 * A saved answer always keeps the exact inputs it consumed. Comparing those consumed Work refs
 * against a point's or live document's current Work distinguishes `current` from
 * `recalculation-needed` without ever mutating or silently substituting the prior calculation.
 */
import { canonicalRouteInput, type WorkKey } from "@pe/host-contracts/agent";
import { workContentBytes } from "../selection/inputs.ts";
import type { CapturedWork, Publication } from "../services.ts";
import { sha256Hex } from "../sha256.ts";

/** Exact content SHA-256 of an uncreated (`revision: 0, doc: null`) Work route. */
const ABSENT_WORK_SHA256 = sha256Hex(workContentBytes(null));

export interface WorkRevisionDrift {
  readonly key: WorkKey;
  readonly consumedRevision: number;
  readonly currentRevision: number | null;
  readonly consumedSha256: string;
  readonly currentSha256: string | null;
}

export type AnswerRecalculationStatus =
  | { readonly state: "current"; readonly drift: readonly [] }
  | {
      readonly state: "recalculation-needed";
      readonly reason: string;
      readonly drift: ReadonlyArray<WorkRevisionDrift>;
    };

/** Canonical map of `{ [route]: revision }` consumed by a saved publication. */
export function consumedWorkRevisions(
  publication: Pick<Publication, "inputs">,
): Readonly<Record<string, number>> {
  return Object.fromEntries(
    publication.inputs.work
      .map((input) => [input.key.route, input.revision] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/**
 * Assess whether a saved publication agrees with `currentWork` (either live Work or a checkpoint's
 * captured Work). Any revision or content-SHA divergence marks the answer `recalculation-needed`
 * while preserving the original answer and its consumed inputs verbatim.
 */
export function assessAnswerFreshness(
  publication: Pick<Publication, "inputs">,
  currentWork: ReadonlyArray<Pick<CapturedWork, "key" | "revision" | "sha256">>,
): AnswerRecalculationStatus {
  const drift: WorkRevisionDrift[] = [];
  for (const input of publication.inputs.work) {
    const targetKey = canonicalRouteInput(input.key);
    const held = currentWork.find((entry) => canonicalRouteInput(entry.key) === targetKey);
    if (held && held.revision === input.revision && held.sha256 === input.sha256) continue;
    // An uncreated Work route (`revision: 0, doc: null`) has no row in a checkpoint's captured
    // Work list until first written; absent in `currentWork` matches that exact empty state.
    if (!held && input.revision === 0 && input.sha256 === ABSENT_WORK_SHA256) continue;
    drift.push({
      key: input.key,
      consumedRevision: input.revision,
      currentRevision: held?.revision ?? null,
      consumedSha256: input.sha256,
      currentSha256: held?.sha256 ?? null,
    });
  }
  if (drift.length === 0) return { state: "current", drift: [] };
  const details = drift.map((entry) =>
    entry.currentRevision === null
      ? `${entry.key.route} revision ${entry.consumedRevision} (not present)`
      : `${entry.key.route} revision ${entry.consumedRevision} (current holds ${entry.currentRevision})`,
  );
  return {
    state: "recalculation-needed",
    reason: `Answered from ${details.join(", ")}`,
    drift,
  };
}
