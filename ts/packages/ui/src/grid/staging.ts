import { useState } from "react";
import type { CellRefusal, CellWrite, WorkKey } from "@pe/host-contracts/agent";
import { cellTargetId } from "@pe/host-contracts/agent/edit-meta";
import { gridRefusalOf, type GridCellEdit, type GridRefusal } from "./grid.tsx";
export type WorkOutcome =
  | { readonly ok: true; readonly revision: number }
  | {
      readonly ok: false;
      readonly stale: boolean;
      readonly error: string;
      readonly cells?: readonly CellRefusal[];
    };

export interface EditWork {
  readonly key: WorkKey | null;
  readonly doc: unknown;
  edit(edits: readonly CellWrite[], label: string): Promise<WorkOutcome>;
}
export async function stageGridEdits(
  work: EditWork,
  sent: readonly { readonly edit: GridCellEdit; readonly write: CellWrite }[],
  label: string,
  onOutcome?: (outcome: WorkOutcome) => void,
): Promise<Omit<GridRefusal, "id">[]> {
  const outcome = await work.edit(
    sent.map(({ write }) => write),
    label,
  );
  onOutcome?.(outcome);
  if (outcome.ok) return [];
  const reasons = new Map(
    outcome.cells?.map(({ target, reason }) => [cellTargetId(target), reason]),
  );
  const held = reasons.size ? "Not staged: another cell in this edit was refused" : outcome.error;
  return sent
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
    refuse: (items: readonly Omit<GridRefusal, "id">[]) => void report(gridRefusalOf(items)),
    stage: async (
      work: EditWork,
      sent: readonly { readonly edit: GridCellEdit; readonly write: CellWrite }[],
      label: string,
      keepUnmatched = false,
    ) => {
      if (!sent.length) return;
      const next = gridRefusalOf(await stageGridEdits(work, sent, label, onOutcome));
      setRefusal((was) =>
        keepUnmatched
          ? (next ?? (was && sent.some(({ edit }) => edit.rowId === was.rowId) ? null : was))
          : next,
      );
    },
  };
}
