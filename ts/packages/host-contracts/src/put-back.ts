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
}
export type StepCell<V extends WrittenCell> =
  | { readonly act: "write"; readonly value: V }
  | {
      readonly act: "put-back";
      readonly value: Pick<V, "wrote">;
      readonly answer: PutBackAnswer | undefined;
    };
interface Receipt<S extends { readonly state: string }> {
  readonly id: string;
  readonly startedAt: string;
  readonly steps: readonly S[];
}

export const RECEIPTS_STAY =
  "Receipts stay on the computer that wrote them, so values written from another computer can only be put back there.";

export function latestWritten<S extends { readonly state: string }, V extends WrittenCell>(
  newestFirst: readonly Receipt<S>[],
  cellsOf: (step: Extract<S, { state: "succeeded" }>) => Iterable<StepCell<V>>,
): Written<V>[] {
  const latest = new Map<string, Written<V> | null>();
  for (const { id, startedAt, steps } of newestFirst)
    for (const step of steps) {
      if (step.state !== "succeeded") continue;
      for (const cell of cellsOf(step as Extract<S, { state: "succeeded" }>)) {
        if (cell.act === "put-back" && !cell.answer?.putBack) continue;
        const { uniqueId, parameterId } = cell.value.wrote;
        const key = `${uniqueId}:${parameterId}`;
        if (!latest.has(key))
          latest.set(
            key,
            cell.act === "write" && cell.value.was.hasValue
              ? { receipt: id, at: startedAt, value: cell.value }
              : null,
          );
      }
    }
  return [...latest.values()].filter((row) => row !== null);
}

const shown = (target: ParameterTarget) => target.displayValue ?? target.rawValue ?? "unset";

export function putBackWords(
  { was, wrote }: WrittenCell,
  { putBack, reason, current }: PutBackAnswer,
): string {
  if (putBack) return `Put back to ${shown(was)}.`;
  if (!current || (current.hasValue === wrote.hasValue && current.rawValue === wrote.rawValue))
    return `Not put back: ${reason ?? "Revit did not say why"}`;
  const same = shown(current) === shown(wrote) ? " They differ past the digits shown." : "";
  return `Not put back. Pe wrote ${shown(wrote)}; Revit now has ${shown(current)}.${same} Nothing was written.`;
}
