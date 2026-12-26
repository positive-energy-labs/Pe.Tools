import type { RevitApplyParameterValues } from "../generated/host-ops.generated.ts";

type ParameterTarget = RevitApplyParameterValues.Res.ParameterTarget;
export interface WrittenCell {
  readonly was: ParameterTarget;
  readonly wrote: ParameterTarget;
}
interface PutBackAnswer {
  readonly putBack: boolean;
  readonly reason?: string | null;
  readonly current?: ParameterTarget | null;
}
export interface Written<V extends WrittenCell> {
  readonly receipt: string;
  readonly at: string;
  readonly value: V;
  readonly stays?: string;
}
export type StepCell<V extends WrittenCell> =
  | { readonly act: "write"; readonly value: V; readonly canPutBack?: boolean | null | undefined }
  | { readonly act: "unread"; readonly value: Pick<V, "wrote"> }
  | {
      readonly act: "put-back";
      readonly value: Pick<V, "wrote">;
      readonly answer: PutBackAnswer | undefined;
    };
interface Receipt {
  readonly id: string;
  readonly startedAt: string;
  readonly steps: readonly { readonly state: string }[];
}
type Succeeded<R extends Receipt> = Extract<R["steps"][number], { state: "succeeded" }>;
export type CellsOf<R extends Receipt, V extends WrittenCell> = (
  step: Succeeded<R>,
  receipt: R,
) => Iterable<StepCell<V>>;

export const RECEIPTS_STAY =
  "Receipts stay on the computer that wrote them, so values written from another computer can only be put back there.";
export const WAS_BLANK = "was blank; can't be put back";

export const writtenTargetKey = ({ documentKey, uniqueId, parameterId, scope }: ParameterTarget) =>
  JSON.stringify([documentKey, uniqueId, parameterId, scope]);

export function latestWritten<R extends Receipt, V extends WrittenCell>(
  newestFirst: readonly R[],
  cellsOf: CellsOf<R, V>,
): Written<V>[] {
  const latest = new Map<string, Written<V> | null>();
  for (const receipt of newestFirst)
    for (const step of receipt.steps) {
      if (step.state !== "succeeded") continue;
      for (const cell of cellsOf(step as Succeeded<R>, receipt)) {
        if (cell.act === "put-back" && !cell.answer?.putBack) continue;
        const key = writtenTargetKey(cell.value.wrote);
        if (!latest.has(key))
          latest.set(
            key,
            cell.act === "write"
              ? {
                  receipt: receipt.id,
                  at: receipt.startedAt,
                  value: cell.value,
                  ...(!(cell.canPutBack ?? cell.value.was.hasValue) && { stays: WAS_BLANK }),
                }
              : null,
          );
      }
    }
  return [...latest.values()].filter((row) => row !== null);
}

const shown = (target: ParameterTarget) => target.displayValue ?? target.rawValue ?? "unset";
const same = (a: ParameterTarget, b: ParameterTarget) =>
  (a.rawValue ?? "") === (b.rawValue ?? "") &&
  (a.hasValue === b.hasValue || a.storageType === "String");

export function putBackWords(
  { was, wrote }: WrittenCell,
  { putBack, reason, current }: PutBackAnswer,
): string {
  if (putBack && !current) return "Put back, but Revit could not read it back.";
  if (putBack && current)
    return same(current, was)
      ? `Put back to ${shown(was)}.`
      : `Put back, but Revit kept ${shown(current)} instead of ${shown(was)}.`;
  if (!current || same(current, wrote)) return `Not put back: ${reason ?? "Revit did not say why"}`;
  const alike = shown(current) === shown(wrote) ? " They differ past the digits shown." : "";
  return `Not put back. Pe wrote ${shown(wrote)}; Revit now has ${shown(current)}.${alike} Nothing was written.`;
}
