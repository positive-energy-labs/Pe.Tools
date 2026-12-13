import { useEffect, useState } from "react";
import { Button, Input } from "@pe/ui/write";
import type { ScheduleColumnDef, ScheduleRowModel } from "../fixtures/types";
import type { ScheduleStore } from "../state/use-schedule-store";

interface CombinedParamEditorProps {
  readonly scheduleId: string;
  readonly row: ScheduleRowModel;
  readonly column: ScheduleColumnDef;
  readonly store: ScheduleStore;
  readonly compact?: boolean;
}

export function CombinedParamEditor({
  scheduleId,
  row,
  column,
  store,
  compact = false,
}: CombinedParamEditorProps) {
  const parts = column.combinedParts ?? [];
  const current = store.getConstituents(scheduleId, row, column.key);
  const currentSig = parts.map((p) => `${p.paramName}=${current[p.paramName] ?? ""}`).join("|");
  const [draft, setDraft] = useState<Record<string, string>>(() => ({ ...current }));

  useEffect(() => {
    setDraft({ ...store.getConstituents(scheduleId, row, column.key) });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- synced by value signature `currentSig`
  }, [scheduleId, row.id, column.key, currentSig]);

  const apply = () => {
    store.stageCombinedEdit(scheduleId, row.id, column.key, draft);
  };

  const dirty = parts.some((p) => (draft[p.paramName] ?? "") !== (current[p.paramName] ?? ""));

  return (
    <div
      className={
        compact ? "inline-flex flex-wrap items-center gap-1.5" : "flex flex-wrap items-end gap-2"
      }
    >
      {parts.map((part, idx) => (
        <div key={part.paramName} className="inline-flex items-center gap-1">
          {idx > 0 && <span className="font-mono text-ink-2">×</span>}
          <label className="inline-flex items-center gap-1">
            {!compact && <span className="text-ink-2">{part.label}</span>}
            <Input
              aria-label={part.label}
              value={draft[part.paramName] ?? ""}
              onChange={(e) => setDraft((prev) => ({ ...prev, [part.paramName]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  apply();
                }
              }}
              className="w-14 text-right font-mono"
            />
            <span className="font-mono text-ink-2">{part.unit}</span>
          </label>
        </div>
      ))}
      <Button
        kind={dirty ? "commit" : "framed"}
        label={compact ? "Stage" : "Stage dimensions"}
        refusal={dirty ? null : "Edit a dimension first"}
        onPress={apply}
      />
    </div>
  );
}
