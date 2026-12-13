import { useEffect, useMemo, useState } from "react";
import {
  Combobox,
  ComboboxClear,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxField,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@pe/ui/tactile";
import { Button, Chip, Input } from "@pe/ui/write";
import { BatchReconciler } from "../components/BatchReconciler";
import { BlastRadiusReview } from "../components/BlastRadiusReview";
import { CombinedParamEditor } from "../components/CombinedParamEditor";
import { PdfSubmittalPlate } from "../components/PdfSubmittalPlate";
import { ScheduleGrid, type ActiveScheduleCell } from "../components/ScheduleGrid";
import { SpecBlueprint } from "../components/SpecBlueprint";
import { VariesBreakdown } from "../components/VariesBreakdown";
import { BBOX_BY_ID } from "../fixtures/schedules-data";
import type { ScheduleStore } from "../state/use-schedule-store";

type DrawerKind = null | "spec" | "batch" | "pdf" | "review";

/**
 * Variant B — Zero-Chrome Sheet + Command Jump:
 * Deletes the sidebar completely for 100% horizontal spreadsheet canvas.
 * Adds an Excel-style Revit Binding & Formula Bar (with inline segmented Combined Param inputs),
 * bottom workbook tabs, instant Combobox schedule jump, and slide-over Drawers for Spec/Batch/PDF/Review.
 */
export function VariantB({ store }: { readonly store: ScheduleStore }) {
  const [openTabs, setOpenTabs] = useState<readonly string[]>(["fan", "grd", "awhp", "p"]);
  const [drawer, setDrawer] = useState<DrawerKind>(null);
  const [rowFilter, setRowFilter] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [activeCell, setActiveCell] = useState<ActiveScheduleCell | null>(null);
  const [formulaText, setFormulaText] = useState("");
  const [landed, setLanded] = useState<{ rowId: string; columnKey: string } | null>(null);

  const schedule = store.activeSchedule;
  const totalStaged = store.stagedChanges.length;

  useEffect(() => {
    setFormulaText(activeCell?.value ?? "");
  }, [activeCell?.row.id, activeCell?.column.key, activeCell?.value]);

  const jumpToSchedule = (id: string | null) => {
    if (!id) return;
    store.setActiveScheduleId(id);
    setOpenTabs((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setActiveCell(null);
    setRowFilter("");
  };

  const visibleRows = useMemo(() => {
    const q = rowFilter.trim().toLowerCase();
    if (!q) return schedule.rows;
    return schedule.rows.filter((r) =>
      Object.values(r.values).some((v) => v.toLowerCase().includes(q)),
    );
  }, [schedule.rows, rowFilter]);

  const placedSchedules = useMemo(
    () => store.schedules.filter((s) => s.inRevit && s.sheet),
    [store.schedules],
  );
  const unplacedSchedules = useMemo(
    () => store.schedules.filter((s) => s.inRevit && !s.sheet),
    [store.schedules],
  );
  const missingSchedules = useMemo(
    () => store.schedules.filter((s) => !s.inRevit),
    [store.schedules],
  );

  const canFormulaEdit =
    activeCell &&
    (activeCell.column.binding === "instance" || activeCell.column.binding === "type");

  const commitFormulaBar = () => {
    if (!activeCell || !canFormulaEdit) return;
    if (formulaText === activeCell.value) return;
    store.stageEdits(
      schedule.id,
      [
        {
          rowId: activeCell.row.id,
          columnKey: activeCell.column.key,
          coord: { row: 0, col: 0 },
          value: formulaText,
        },
      ],
      "human",
    );
  };

  const activeBbox = activeCell?.overlay?.pdfRefId
    ? BBOX_BY_ID.get(activeCell.overlay.pdfRefId)
    : undefined;

  return (
    <div data-ground="page" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Ultra-slim Top Timetable Strip — zero sidebar */}
      <div
        data-ground="artifact"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-2 py-1"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Combobox
            value={schedule.id}
            onValueChange={(next: string | null) => jumpToSchedule(next)}
            autoHighlight
          >
            <ComboboxField className="w-64">
              <ComboboxInput aria-label="Jump to any schedule" placeholder="Jump schedule (29)…" />
              <ComboboxClear aria-label="Clear search">×</ComboboxClear>
              <ComboboxTrigger aria-label="Open schedule list">▾</ComboboxTrigger>
            </ComboboxField>
            <ComboboxContent sideOffset={4} align="start">
              <ComboboxEmpty>No matching schedule.</ComboboxEmpty>
              <ComboboxList>
                <ComboboxGroup>
                  <ComboboxGroupLabel>
                    Placed on Sheets ({placedSchedules.length})
                  </ComboboxGroupLabel>
                  {placedSchedules.map((s) => (
                    <ComboboxItem key={s.id} value={s.id} label={s.name}>
                      <span className="truncate">{s.name}</span>
                      <span className="font-mono text-[11px] text-ink-2">
                        {s.sheet} · {s.rows.length}r
                      </span>
                    </ComboboxItem>
                  ))}
                </ComboboxGroup>
                <ComboboxGroup>
                  <ComboboxGroupLabel>
                    Working / Unplaced ({unplacedSchedules.length})
                  </ComboboxGroupLabel>
                  {unplacedSchedules.map((s) => (
                    <ComboboxItem key={s.id} value={s.id} label={s.name}>
                      <span className="truncate">{s.name}</span>
                      <span className="font-mono text-[11px] text-ink-mute">{s.rows.length}r</span>
                    </ComboboxItem>
                  ))}
                </ComboboxGroup>
                <ComboboxGroup>
                  <ComboboxGroupLabel>
                    Firm Standard — Missing ({missingSchedules.length})
                  </ComboboxGroupLabel>
                  {missingSchedules.map((s) => (
                    <ComboboxItem key={s.id} value={s.id} label={s.name}>
                      <span className="truncate text-ink-2 italic">{s.name}</span>
                      <span className="font-mono text-[11px] text-ink-mute">create</span>
                    </ComboboxItem>
                  ))}
                </ComboboxGroup>
              </ComboboxList>
            </ComboboxContent>
          </Combobox>

          <Chip>{schedule.sheet ?? "Unplaced"}</Chip>
          <Input
            aria-label="Quick row filter"
            placeholder="Filter rows (view-only)…"
            value={rowFilter}
            onChange={(e) => setRowFilter(e.target.value)}
            className="w-44"
          />
          {schedule.columns.some((c) => c.isHidden) && (
            <Button
              kind="quiet"
              label={showHidden ? "Hide hidden" : "Hidden cols"}
              pressed={showHidden}
              onPress={() => setShowHidden((v) => !v)}
            />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            kind="quiet"
            label="Undo"
            refusal={store.canUndo ? null : "Nothing to undo"}
            onPress={store.undo}
          />
          <Button
            kind="quiet"
            label="Redo"
            refusal={store.canRedo ? null : "Nothing to redo"}
            onPress={store.redo}
          />
          <Button
            kind="framed"
            label="Spec JSON"
            pressed={drawer === "spec"}
            onPress={() => setDrawer(drawer === "spec" ? null : "spec")}
          />
          <Button
            kind="framed"
            label="Batch (27)"
            pressed={drawer === "batch"}
            onPress={() => setDrawer(drawer === "batch" ? null : "batch")}
          />
          <Button
            kind="framed"
            label={`PDF${schedule.pdfIds.length ? ` (${schedule.pdfIds.length})` : ""}`}
            pressed={drawer === "pdf"}
            onPress={() => setDrawer(drawer === "pdf" ? null : "pdf")}
          />
          <Button
            kind={totalStaged > 0 ? "commit" : "framed"}
            label={`Review & Write${totalStaged > 0 ? ` (${totalStaged})` : ""}`}
            onPress={() => setDrawer("review")}
          />
        </div>
      </div>

      {/* Excel-style Revit Binding & Formula Bar */}
      <div className="flex min-h-9 flex-wrap items-center gap-2 border-b border-line-2 bg-(--page) px-2 py-1">
        {activeCell ? (
          <>
            <span className="inline-flex items-center gap-1 rounded-(--radius) border border-line bg-(--artifact) px-1.5 py-0.5 font-mono">
              <span className="font-strong">{activeCell.row.tag}</span>
              <span className="text-ink-mute">/</span>
              <span>{activeCell.column.label}</span>
            </span>

            <Chip
              tone={
                activeCell.column.binding === "type"
                  ? "caution"
                  : activeCell.column.binding === "combined"
                    ? "pea"
                    : undefined
              }
            >
              {activeCell.column.binding === "type"
                ? `TYPE · ${activeCell.siblingRows.length} rows`
                : activeCell.column.binding.toUpperCase()}
            </Chip>

            {activeCell.column.binding === "combined" ? (
              <CombinedParamEditor
                scheduleId={schedule.id}
                row={activeCell.row}
                column={activeCell.column}
                store={store}
                compact
              />
            ) : activeCell.value === "<varies>" ? (
              <Popover>
                <PopoverTrigger data-control="framed">
                  Inspect {activeCell.row.elementCount} varying instances ▾
                </PopoverTrigger>
                <PopoverContent side="bottom" align="start" style={{ inlineSize: "460px" }}>
                  <VariesBreakdown
                    scheduleId={schedule.id}
                    row={activeCell.row}
                    column={activeCell.column}
                    store={store}
                  />
                </PopoverContent>
              </Popover>
            ) : (
              <div className="flex min-w-44 flex-1 items-center gap-1.5">
                <Input
                  aria-label="Formula bar cell value"
                  value={formulaText}
                  readOnly={!canFormulaEdit}
                  onChange={(e) => setFormulaText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitFormulaBar();
                    }
                  }}
                  onBlur={commitFormulaBar}
                  className="max-w-md flex-1 font-mono"
                />
                {activeCell.column.unit && (
                  <span className="font-mono text-ink-2">{activeCell.column.unit}</span>
                )}
              </div>
            )}

            {/* Inline quick resolution for Drift / Pea / PDF right on the formula bar */}
            <div className="ml-auto flex flex-wrap items-center gap-1">
              {activeCell.overlay?.driftValue && (
                <>
                  <Chip tone="alarm">Revit: {activeCell.overlay.driftValue}</Chip>
                  <Button
                    kind="framed"
                    label="Adopt Revit"
                    onPress={() =>
                      store.resolveDrift(
                        schedule.id,
                        activeCell.row.id,
                        activeCell.column.key,
                        "adopt-revit",
                      )
                    }
                  />
                  <Button
                    kind="quiet"
                    label="Keep staged"
                    onPress={() =>
                      store.resolveDrift(
                        schedule.id,
                        activeCell.row.id,
                        activeCell.column.key,
                        "keep-staged",
                      )
                    }
                  />
                </>
              )}
              {activeCell.overlay?.stagedBy === "pea" && (
                <Button
                  kind="commit"
                  label="Accept Pea"
                  onPress={() =>
                    store.acceptPeaCell(schedule.id, activeCell.row.id, activeCell.column.key)
                  }
                />
              )}
              {activeBbox && (
                <Button
                  kind="quiet"
                  label={`PDF p.${activeBbox.page}`}
                  onPress={() => setDrawer("pdf")}
                />
              )}
              {activeCell.overlay?.stagedBy && (
                <Button
                  kind="quiet"
                  label="Revert"
                  onPress={() =>
                    store.revertCell(schedule.id, activeCell.row.id, activeCell.column.key)
                  }
                />
              )}
            </div>
          </>
        ) : (
          <span className="text-ink-2">
            Full-canvas spreadsheet · Click any cell to inspect Revit Type/Instance binding, edit
            Combined dimensions, or paste TSV blocks.
          </span>
        )}
      </div>

      {/* 100% Width Full-Bleed Grid */}
      <div className="flex min-h-0 flex-1 flex-col">
        <ScheduleGrid
          schedule={schedule}
          store={store}
          rows={visibleRows}
          showHidden={showHidden}
          activeCell={activeCell}
          landed={landed}
          onActiveCellChange={setActiveCell}
        />
      </div>

      {/* Spreadsheet Workbook Bottom Tab Rail (leaves room for bottom-center protoui pill) */}
      <div
        data-ground="artifact"
        className="flex items-center justify-between gap-2 border-t border-line-2 px-2 py-1"
      >
        <div className="flex items-center gap-1 overflow-x-auto">
          {openTabs.map((id) => {
            const s = store.schedules.find((x) => x.id === id);
            if (!s) return null;
            const c = store.countsBySchedule.get(id);
            const active = id === schedule.id;
            return (
              <button
                key={id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => jumpToSchedule(id)}
                className="inline-flex items-center gap-1.5 rounded-(--radius) border border-line px-2 py-0.5 whitespace-nowrap hover:bg-(--hover)"
              >
                <span className={active ? "font-strong" : "text-ink-2"}>{s.shortName}</span>
                {c && c.human > 0 && <span className="sn-dot" data-on="true" />}
                {c && c.pea > 0 && <span className="sn-dot" data-tone="pea" />}
                {c && c.drift > 0 && <span className="sn-dot" data-tone="alarm" />}
              </button>
            );
          })}
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-ink-2">
          <span>
            {visibleRows.length} rows · {schedule.columns.filter((c) => !c.isHidden).length} cols
          </span>
        </div>
      </div>

      {/* Slide-over Drawers for secondary concerns — Escape returns straight to active cell */}
      <Drawer open={drawer !== null} onOpenChange={(o) => !o && setDrawer(null)} side="right" modal>
        <DrawerContent
          style={{
            inlineSize:
              drawer === "spec" || drawer === "batch" ? "min(820px, 92vw)" : "min(520px, 92vw)",
          }}
        >
          <div className="flex items-center justify-between gap-2 border-b border-line pb-2">
            <div>
              <DrawerTitle>
                {drawer === "spec" && `${schedule.name} — Portable Spec`}
                {drawer === "batch" && "Batch Apply — batch-all-mech.json (27 schedules)"}
                {drawer === "pdf" && "PDF Submittal BBox Provenance"}
                {drawer === "review" && "Shared Work Review & Blast Radius"}
              </DrawerTitle>
              <DrawerDescription>
                {drawer === "spec" &&
                  "Drag $include fragments, edit schema-validated JSON, capture or reconcile."}
                {drawer === "batch" &&
                  "Preflight missing parameters and apply firm-standard mechanical schedules."}
                {drawer === "pdf" &&
                  "Click any bounding box to jump straight to its cell in the live sheet."}
                {drawer === "review" &&
                  "Verify Human edits, Pea proposals, and Type blast radius before committing."}
              </DrawerDescription>
            </div>
            <DrawerClose data-control="quiet">Esc · Close</DrawerClose>
          </div>
          <div className="mt-2 flex min-h-0 flex-1 flex-col overflow-auto">
            {drawer === "spec" && (
              <SpecBlueprint
                schedule={schedule}
                store={store}
                focusedColumnKey={activeCell?.column.key ?? null}
              />
            )}
            {drawer === "batch" && (
              <BatchReconciler
                store={store}
                onOpenSchedule={(id) => {
                  jumpToSchedule(id);
                  setDrawer(null);
                }}
              />
            )}
            {drawer === "pdf" && (
              <PdfSubmittalPlate
                pdfId={activeBbox?.pdfId ?? schedule.pdfIds[0] ?? null}
                activeBboxId={activeBbox?.id ?? null}
                store={store}
                onSelectBbox={(box) => {
                  setLanded({ rowId: box.rowId, columnKey: box.columnKey });
                  setDrawer(null);
                }}
              />
            )}
            {drawer === "review" && (
              <BlastRadiusReview
                store={store}
                commandPrefix="vb"
                onJumpToCell={(sId, rowId, columnKey) => {
                  jumpToSchedule(sId);
                  setLanded({ rowId, columnKey });
                  setDrawer(null);
                }}
              />
            )}
          </div>
        </DrawerContent>
      </Drawer>
    </div>
  );
}
