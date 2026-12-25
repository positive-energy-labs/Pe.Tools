import { z } from "zod";

interface WrittenTarget {
  readonly elementId: number;
  readonly uniqueId: string;
  readonly elementLabel?: string | null;
  readonly parameterId: number;
  readonly parameterName?: string | null;
  readonly scope?: string | null;
  readonly hasValue: boolean;
  readonly displayValue?: string | null;
}
export interface WrittenCell {
  readonly was: WrittenTarget;
  readonly wrote: WrittenTarget;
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
      readonly answer: { readonly putBack: boolean } | undefined;
    };
interface Receipt<S extends { readonly state: string }> {
  readonly id: string;
  readonly startedAt: string;
  readonly steps: readonly S[];
}

export const putBackInput = z.strictObject({
  values: z
    .array(
      z.strictObject({
        receipt: z.string(),
        uniqueId: z.string(),
        parameterId: z.number().int(),
      }),
    )
    .min(1)
    .readonly(),
});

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
