import { useState } from "react";
import { Button, Chip, Input } from "@pe/ui/write";
import type { ScheduleColumnDef, ScheduleRowModel } from "../fixtures/types";
import type { ScheduleStore } from "../state/use-schedule-store";

interface VariesBreakdownProps {
  readonly scheduleId: string;
  readonly row: ScheduleRowModel;
  readonly column: ScheduleColumnDef;
  readonly store: ScheduleStore;
}

export function VariesBreakdown({ scheduleId, row, column, store }: VariesBreakdownProps) {
  const members = row.variesByColumn?.[column.key] ?? [];
  const nums = members.map((m) => Number(m.value)).filter((n) => !Number.isNaN(n));
  const min = nums.length ? Math.min(...nums) : null;
  const max = nums.length ? Math.max(...nums) : null;
  const [uniform, setUniform] = useState("");

  const applyUniform = () => {
    if (!uniform.trim()) return;
    store.stageEdits(
      scheduleId,
      [{ rowId: row.id, columnKey: column.key, coord: { row: 0, col: 0 }, value: uniform.trim() }],
      "human",
    );
    setUniform("");
  };

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Chip tone="caution">&lt;varies&gt; · {row.elementCount} instances</Chip>
          {min !== null && max !== null && (
            <span className="font-mono text-ink-2">
              range {min}–{max} {column.unit ?? ""}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Input
            aria-label={`Uniform value for all ${row.elementCount} instances`}
            placeholder={`Set all ${row.elementCount}…`}
            value={uniform}
            onChange={(e) => setUniform(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && applyUniform()}
            className="w-28 font-mono"
          />
          <Button
            kind="framed"
            label={`Override ×${row.elementCount}`}
            refusal={uniform.trim() ? null : "Type a uniform value"}
            onPress={applyUniform}
          />
        </div>
      </div>

      {members.length > 0 && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-1 border-t border-line pt-1.5">
          {members.map((m) => (
            <div
              key={m.instanceKey}
              className="flex items-center justify-between gap-2 rounded-(--radius) border border-line px-1.5 py-0.5"
            >
              <span className="truncate text-ink-2">
                {m.level} · {m.room}
              </span>
              <span className="font-mono">
                {m.value} {column.unit ?? ""}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
