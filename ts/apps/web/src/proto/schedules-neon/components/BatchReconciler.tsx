import { useMemo, useState } from "react";
import { Section } from "@pe/ui/pane";
import { Button, Chip } from "@pe/ui/write";
import { BATCH_ALL_MECH_ENTRIES } from "../fixtures/schedules-data";
import type { ScheduleStore } from "../state/use-schedule-store";

interface BatchReconcilerProps {
  readonly store: ScheduleStore;
  readonly onOpenSchedule?: (scheduleId: string) => void;
}

export function BatchReconciler({ store, onOpenSchedule }: BatchReconcilerProps) {
  const entries = useMemo(() => {
    const byId = new Map(store.schedules.map((s) => [s.id, s]));
    return BATCH_ALL_MECH_ENTRIES.map((e) => {
      const live = byId.get(e.scheduleId);
      return {
        ...e,
        inRevit: live?.inRevit ?? e.inRevit,
        status: live?.specStatus ?? e.status,
      };
    });
  }, [store.schedules]);

  const [checkedPaths, setCheckedPaths] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        entries
          .filter((e) => e.status === "missing-in-revit" || e.status === "drifted")
          .map((e) => e.filePath),
      ),
  );

  const toggle = (path: string) => {
    setCheckedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const missingCount = entries.filter((e) => !e.inRevit).length;
  const driftedCount = entries.filter((e) => e.status === "drifted").length;
  const blockedCount = entries.filter((e) => e.missingParams.length > 0).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono font-strong">batch-all-mech.json</span>
          <Chip>{entries.length} schedules</Chip>
          <Chip tone={missingCount > 0 ? "caution" : "done"}>{missingCount} missing</Chip>
          {driftedCount > 0 && <Chip tone="caution">{driftedCount} drifted</Chip>}
          {blockedCount > 0 && <Chip tone="alarm">{blockedCount} missing params</Chip>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            kind="quiet"
            label="Select actionable"
            onPress={() =>
              setCheckedPaths(
                new Set(entries.filter((e) => e.status !== "aligned").map((e) => e.filePath)),
              )
            }
          />
          <Button
            kind="quiet"
            label="All"
            onPress={() => setCheckedPaths(new Set(entries.map((e) => e.filePath)))}
          />
          <Button kind="quiet" label="None" onPress={() => setCheckedPaths(new Set())} />
          <Button
            kind="commit"
            label={`Apply ${checkedPaths.size} to Revit`}
            refusal={checkedPaths.size === 0 ? "Select at least one schedule" : null}
            onPress={() => store.runBatchApply([...checkedPaths])}
          />
        </div>
      </div>

      <div className="sn-grid-batch">
        <div className="min-h-0 overflow-auto rounded-(--radius) border border-line">
          <table className="w-full border-collapse text-left">
            <thead className="sticky top-0 bg-(--artifact) text-ink-2">
              <tr className="border-b border-line-2">
                <th className="w-7 px-2 py-1">
                  <span className="sr-only">Pick</span>
                </th>
                <th className="px-2 py-1">Schedule Spec</th>
                <th className="px-2 py-1">Sheet</th>
                <th className="px-2 py-1">Status</th>
                <th className="px-2 py-1">Preflight</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => {
                const checked = checkedPaths.has(e.filePath);
                return (
                  <tr key={e.filePath} className="border-b border-line hover:bg-(--hover)">
                    <td className="px-2 py-1">
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={`Select ${e.name}`}
                        onChange={() => toggle(e.filePath)}
                      />
                    </td>
                    <td className="px-2 py-1">
                      <button
                        type="button"
                        className="text-left hover:underline"
                        onClick={() => onOpenSchedule?.(e.scheduleId)}
                      >
                        <div className="font-strong">{e.name}</div>
                        <div className="font-mono text-[11px] text-ink-mute">{e.filePath}</div>
                      </button>
                    </td>
                    <td className="px-2 py-1 font-mono text-ink-2">{e.sheet ?? "—"}</td>
                    <td className="px-2 py-1">
                      <Chip
                        tone={
                          e.status === "aligned"
                            ? "done"
                            : e.status === "missing-params"
                              ? "alarm"
                              : "caution"
                        }
                      >
                        {e.status}
                      </Chip>
                    </td>
                    <td className="px-2 py-1 font-mono text-[11px] text-ink-2">
                      {e.missingParams.length > 0 ? (
                        <span data-tone="alarm">missing: {e.missingParams.join(", ")}</span>
                      ) : e.warnings.length > 0 ? (
                        <span data-tone="caution">{e.warnings[0]}</span>
                      ) : e.inRevit ? (
                        "in project"
                      ) : (
                        `ready · ${e.fieldCount} cols`
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="flex min-h-0 flex-col gap-2 overflow-auto">
          <Section
            label="Batch Receipts"
            aside={<span className="font-mono text-ink-2">{store.batchReceipts.length}</span>}
          >
            {store.batchReceipts.length === 0 ? (
              <p className="m-0 text-ink-2">
                Run Apply to preview created, reconciled, and parameter-skipped schedules.
              </p>
            ) : (
              <div className="grid gap-1.5">
                {store.batchReceipts.map((r) => (
                  <div
                    key={r.filePath}
                    data-ground="artifact"
                    data-damage={r.action === "skipped" ? "missing" : undefined}
                    className="rounded-(--radius) p-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-strong">{r.name}</span>
                      <Chip
                        tone={
                          r.action === "created" || r.action === "reconciled"
                            ? "done"
                            : r.action === "skipped"
                              ? "alarm"
                              : undefined
                        }
                      >
                        {r.action}
                      </Chip>
                    </div>
                    <div className="font-mono text-[11px] text-ink-2">
                      {r.fieldsApplied} fields · {r.durationMs} ms
                    </div>
                    {r.warnings.map((w, idx) => (
                      <div key={idx} data-tone="caution" className="text-[11px]">
                        {w}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </Section>
        </div>
      </div>
    </div>
  );
}
