import type { DuctsCalcOverview, DuctsCalcResponse } from "@pe/ducts-contract/fans/calc-read";
import type { CalcNote } from "@pe/ducts-contract/duct-inputs";
import type { Immutable } from "@pe/host-contracts/agent/route-types";
type Tier = "taken" | "accept" | "preview";
type Compact = Immutable<DuctsCalcOverview["blockers"][number]>;
type Detailed = Immutable<Extract<DuctsCalcResponse, { kind: "inputs" }>["blockers"][number]>;
export type CalcBlocker = Detailed;

type Closer =
  | Pick<Compact, "closer" | "kind" | "proposal">
  | Pick<Detailed, "closer" | "kind" | "proposal">;
export const closerKind = (blocker: Pick<Closer, "closer">) =>
  typeof blocker.closer === "string" ? blocker.closer : blocker.closer.kind;

export const healPair = (blocker: Closer): readonly [string, string] | null =>
  blocker.proposal?.pair ??
  (typeof blocker.closer === "string" ? null : (blocker.closer.candidate?.pair ?? null));

export function tierOf(blocker: Closer): Tier {
  if (blocker.kind === "open-end") return healPair(blocker) ? "preview" : "accept";
  switch (closerKind(blocker)) {
    case "heal":
      return "preview";
    case "ruling":
    case "default":
      return "accept";
  }
}

export function isConsequence(
  blocker: Pick<Compact, "causedBy">,
  present: ReadonlySet<string>,
): boolean {
  return blocker.causedBy != null && present.has(blocker.causedBy);
}
export const presentIds = (blockers: readonly Pick<Compact, "id">[]) =>
  new Set(blockers.map((b) => b.id));

export function tierCounts(blockers: readonly (Compact | Detailed)[]): Record<Tier, number> {
  const counts: Record<Tier, number> = { taken: 0, accept: 0, preview: 0 };
  const present = presentIds(blockers);
  for (const blocker of blockers)
    if (!isConsequence(blocker, present)) counts[tierOf(blocker)] += 1;
  return counts;
}

export function takenClosures(notes: readonly CalcNote[]): string[] {
  return notes.filter((n) => n.kind === "auto-join").map((n) => n.text);
}

export function detailOf(blocker: Compact): Detailed {
  return {
    ...blocker,
    detail: "Read blocker details to see the explanation",
    closer: { kind: blocker.closer, note: "" },
  };
}
