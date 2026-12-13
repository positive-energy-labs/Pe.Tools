import { useMemo } from "react";
import { Section } from "@pe/ui/pane";
import { Button, Chip, ValueDiff, type Plan } from "@pe/ui/write";
import type { ScheduleStore, StagedChangeSummary } from "../state/use-schedule-store";

interface BlastRadiusReviewProps {
  readonly scheduleId?: string;
  readonly store: ScheduleStore;
  readonly onJumpToCell?: (scheduleId: string, rowId: string, columnKey: string) => void;
  readonly commandPrefix: string;
}

export function BlastRadiusReview({
  scheduleId,
  store,
  onJumpToCell,
  commandPrefix,
}: BlastRadiusReviewProps) {
  const changes = useMemo<readonly StagedChangeSummary[]>(
    () =>
      scheduleId
        ? store.stagedChanges.filter((c) => c.scheduleId === scheduleId)
        : store.stagedChanges,
    [scheduleId, store.stagedChanges],
  );

  const humanChanges = changes.filter((c) => c.actor === "human");
  const peaChanges = changes.filter((c) => c.actor === "pea");
  const driftBlockers = changes.filter((c) => c.hasDrift);
  const totalElements = changes.reduce((sum, c) => sum + c.affectedElements, 0);
  const typeBlastCount = changes.filter(
    (c) => (c.binding === "type" || c.binding === "combined") && c.affectedRowTags.length > 1,
  ).length;

  const buildPlan = (): Plan => ({
    sentence: `Write ${changes.length} staged change(s) affecting ${totalElements} Revit element(s)${
      typeBlastCount > 0 ? ` (${typeBlastCount} Type-level)` : ""
    }`,
    rows: changes.slice(0, 8).map((c) => (
      <div key={c.key} className="flex items-center justify-between gap-2 font-mono">
        <span className="truncate">
          {c.affectedRowTags.length > 1 ? `${c.affectedRowTags.join(", ")}` : c.rowTag} ·{" "}
          {c.columnLabel}
        </span>
        <ValueDiff from={c.from} to={c.to} />
      </div>
    )),
    apply: () => store.commitToRevit(scheduleId),
  });

  const refusal =
    changes.length === 0
      ? "Nothing staged"
      : driftBlockers.length > 0
        ? `Resolve ${driftBlockers.length} drifted cell(s) first`
        : null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Chip>{changes.length} staged</Chip>
          <Chip tone={totalElements > changes.length ? "caution" : undefined}>
            {totalElements} Revit elements
          </Chip>
          {peaChanges.length > 0 && <Chip tone="pea">{peaChanges.length} pea</Chip>}
          {driftBlockers.length > 0 && <Chip tone="alarm">{driftBlockers.length} drift</Chip>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {scheduleId && peaChanges.length > 0 && (
            <Button
              kind="framed"
              label={`Accept ${peaChanges.length} Pea`}
              onPress={() => store.acceptAllPea(scheduleId)}
            />
          )}
          <Button
            kind="commit"
            name={`--pe.${commandPrefix}.commit`}
            label="Write to Revit"
            refusal={refusal}
            plan={buildPlan}
          />
        </div>
      </div>

      {changes.length === 0 ? (
        <p className="m-0 py-4 text-center text-ink-2">
          No staged edits in Shared Work. Edit any cell or paste TSV blocks from Excel.
        </p>
      ) : (
        <>
          {humanChanges.length > 0 && (
            <Section label={`Staged by you (${humanChanges.length})`}>
              <div className="grid gap-1.5">
                {humanChanges.map((item) => (
                  <ChangeRow key={item.key} item={item} store={store} onJumpToCell={onJumpToCell} />
                ))}
              </div>
            </Section>
          )}
          {peaChanges.length > 0 && (
            <Section label={`Proposed by Pea (${peaChanges.length})`}>
              <div className="grid gap-1.5">
                {peaChanges.map((item) => (
                  <ChangeRow key={item.key} item={item} store={store} onJumpToCell={onJumpToCell} />
                ))}
              </div>
            </Section>
          )}
        </>
      )}
    </div>
  );
}

function ChangeRow({
  item,
  store,
  onJumpToCell,
}: {
  item: StagedChangeSummary;
  store: ScheduleStore;
  onJumpToCell?: (scheduleId: string, rowId: string, columnKey: string) => void;
}) {
  const isBlast =
    (item.binding === "type" || item.binding === "combined") && item.affectedElements > 1;

  return (
    <div
      data-ground="artifact"
      data-damage={item.hasDrift ? "drift" : undefined}
      className="flex flex-col gap-1 rounded-(--radius) p-2"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="min-w-0 truncate text-left font-strong hover:underline"
          onClick={() => onJumpToCell?.(item.scheduleId, item.rowId, item.columnKey)}
        >
          <span className="font-mono">{item.rowTag}</span> · {item.columnLabel}
        </button>
        <div className="flex shrink-0 items-center gap-1">
          {item.actor === "pea" && <Chip tone="pea">pea</Chip>}
          {isBlast && (
            <Chip tone="caution">
              {item.binding === "type" ? "TYPE" : "GROUP"} ×{item.affectedElements}
            </Chip>
          )}
          {item.hasDrift && <Chip tone="alarm">Revit: {item.driftValue}</Chip>}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 font-mono">
        <ValueDiff from={item.from} to={item.to} />
        <div className="flex items-center gap-1">
          {item.hasDrift && (
            <>
              <Button
                kind="quiet"
                label="Adopt Revit"
                onPress={() =>
                  store.resolveDrift(item.scheduleId, item.rowId, item.columnKey, "adopt-revit")
                }
              />
              <Button
                kind="framed"
                label="Overwrite"
                onPress={() =>
                  store.resolveDrift(item.scheduleId, item.rowId, item.columnKey, "keep-staged")
                }
              />
            </>
          )}
          {item.actor === "pea" && !item.hasDrift && (
            <Button
              kind="framed"
              label="Accept"
              onPress={() => store.acceptPeaCell(item.scheduleId, item.rowId, item.columnKey)}
            />
          )}
          <Button
            kind="quiet"
            label="Revert"
            onPress={() => store.revertCell(item.scheduleId, item.rowId, item.columnKey)}
          />
        </div>
      </div>

      {isBlast && item.affectedRowTags.length > 1 && (
        <div className="font-mono text-ink-2">
          Affects rows: {item.affectedRowTags.join(", ")}
          {item.crossSchedules.length > 0 && ` · Also in: ${item.crossSchedules.join(", ")}`}
        </div>
      )}
      {item.peaReason && <div className="text-ink-2">{item.peaReason}</div>}
    </div>
  );
}
