import { canonicalRouteInput, type WorkKey } from "@pe/host-contracts/agent";
import { workContentBytes } from "../selection/inputs.ts";
import type { CapturedWork, Publication } from "../services.ts";
import { sha256Hex } from "../sha256.ts";

const ABSENT_WORK_SHA256 = sha256Hex(workContentBytes(null));

export interface WorkRevisionDrift {
  readonly key: WorkKey;
  readonly consumedRevision: number;
  readonly currentRevision: number | null;
  readonly consumedSha256: string;
  readonly currentSha256: string | null;
}

export type AnswerFreshness =
  | { readonly state: "current"; readonly drift: readonly [] }
  | {
      readonly state: "refresh-needed";
      readonly reason: string;
      readonly drift: ReadonlyArray<WorkRevisionDrift>;
    };

export function assessAnswerFreshness(
  publication: Pick<Publication, "inputs">,
  currentWork: ReadonlyArray<Pick<CapturedWork, "key" | "revision" | "sha256">>,
): AnswerFreshness {
  const drift: WorkRevisionDrift[] = [];
  for (const input of publication.inputs.work) {
    const targetKey = canonicalRouteInput(input.key);
    const held = currentWork.find((entry) => canonicalRouteInput(entry.key) === targetKey);
    if (held && held.revision === input.revision && held.sha256 === input.sha256) continue;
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
  const details = drift.map((entry) => {
    if (entry.currentRevision === null) {
      return `${entry.key.route} revision ${entry.consumedRevision} (not captured)`;
    }
    if (entry.currentRevision === entry.consumedRevision) {
      return `${entry.key.route} revision ${entry.consumedRevision} (content changed)`;
    }
    return `${entry.key.route} revision ${entry.consumedRevision} (point holds ${entry.currentRevision})`;
  });
  return {
    state: "refresh-needed",
    reason: `Answered from ${details.join(", ")}`,
    drift,
  };
}
