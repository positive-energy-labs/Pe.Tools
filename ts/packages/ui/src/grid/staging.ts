import { useState } from "react";
import type { CellRefusal, CellWrite, WorkKey } from "@pe/host-contracts/agent";
import { cellTargetId } from "@pe/host-contracts/agent/edit-meta";
import { gridRefusalOf, type GridCellEdit, type GridRefusal } from "./grid.tsx";
export type WorkOutcome =
  | { readonly ok: true; readonly revision: number; readonly cells?: readonly CellRefusal[] }
  | {
      readonly ok: false;
      readonly stale: boolean;
      readonly error: string;
      readonly cells?: readonly CellRefusal[];
    };

export interface EditWork {
  readonly key: WorkKey | null;
  readonly doc: unknown;
  edit(
    edits: readonly CellWrite[],
    label: string,
    options?: { readonly partial?: true },
  ): Promise<WorkOutcome>;
}
export async function stageGridEdits(
  work: EditWork,
  sent: readonly { readonly edit: GridCellEdit; readonly write: CellWrite }[],
  label: string,
  onOutcome?: (outcome: WorkOutcome) => void,
): Promise<Omit<GridRefusal, "id">[]> {
  const okVal =
    sent.length > 1 &&
    sent.every(({ write: w }) => w.target.at === "parameter" && ("text" in w || "value" in w));
  const outcome = await work.edit(
    sent.map(({ write }) => write),
    label,
    okVal ? { partial: true } : undefined,
  );
  const bad = outcome.ok ? outcome.cells : undefined;
  const err = bad?.length ? `${bad.length} refused (${bad[0]!.reason})` : "";
  onOutcome?.(bad?.length ? { ok: false, stale: false, error: err, cells: bad } : outcome);
  if (outcome.ok && !bad?.length) return [];
  const reasons = new Map((bad ?? outcome.cells)?.map((c) => [cellTargetId(c.target), c.reason]));
  const held = outcome.ok
    ? ""
    : reasons.size
      ? "Not staged: another cell in this edit was refused"
      : outcome.error;
  return (bad?.length ? sent.filter(({ write }) => reasons.has(cellTargetId(write.target))) : sent)
    .map(({ edit, write }) => ({ edit, own: reasons.get(cellTargetId(write.target)) }))
    .sort((a, b) => Number(!a.own) - Number(!b.own))
    .map(({ edit, own }) => ({
      rowId: edit.rowId,
      columnKey: edit.columnKey,
      text: edit.value,
      reason: own ?? held,
    }));
}

export function useGridStaging(onOutcome?: (outcome: WorkOutcome) => void) {
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const report = (next: GridRefusal | null) => (
    setRefusal(next),
    next && onOutcome?.({ ok: false, stale: false, error: next.reason })
  );
  return {
    refusal,
    onRefusal: (next: GridRefusal) => void report(next),
    refuse: (items: readonly Omit<GridRefusal, "id" | "cells">[]) =>
      void report(gridRefusalOf(items)),
    stage: async (
      work: EditWork,
      sent: readonly { readonly edit: GridCellEdit; readonly write: CellWrite }[],
      label: string,
    ) => {
      if (!sent.length) return;
      const failed = await stageGridEdits(work, sent, label, onOutcome);
      setRefusal((was) => {
        const prev = was ? (was.cells ?? [was]) : [];
        const kept = prev.filter(
          (c) => !sent.some(({ edit: e }) => e.rowId === c.rowId && e.columnKey === c.columnKey),
        );
        if (failed.length) return gridRefusalOf([...failed, ...kept]);
        return !kept.length
          ? null
          : kept.length === prev.length
            ? was
            : { ...kept[0]!, id: was!.id, cells: kept };
      });
    },
  };
}
