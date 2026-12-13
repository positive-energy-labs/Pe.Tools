import { useMemo, useState } from "react";
import { List, useCollection, type Node } from "@pe/ui/list";
import { Pane, Split } from "@pe/ui/pane";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@pe/ui/tactile";
import { Button, Chip, Input, Switcher } from "@pe/ui/write";
import { BatchReconciler } from "../components/BatchReconciler";
import { BlastRadiusReview } from "../components/BlastRadiusReview";
import { CombinedParamEditor } from "../components/CombinedParamEditor";
import { PdfSubmittalPlate } from "../components/PdfSubmittalPlate";
import { ScheduleGrid, type ActiveScheduleCell } from "../components/ScheduleGrid";
import { SpecBlueprint } from "../components/SpecBlueprint";
import { VariesBreakdown } from "../components/VariesBreakdown";
import { BBOX_BY_ID } from "../fixtures/schedules-data";
import type { ScheduleDataset } from "../fixtures/types";
import type { ScheduleStore } from "../state/use-schedule-store";

type Lens = "live" | "spec" | "batch";
type RosterFacet = "all" | "staged" | "placed" | "attention";

interface RosterItem {
  readonly kind: "group" | "schedule";
  readonly label: string;
  readonly schedule?: ScheduleDataset;
}

export function VariantA({ store }: { readonly store: ScheduleStore }) {
  const [lens, setLens] = useState<Lens>("live");
  const [facet, setFacet] = useState<RosterFacet>("all");
  const [rowFilter, setRowFilter] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [activeCell, setActiveCell] = useState<ActiveScheduleCell | null>(null);
  const [landed, setLanded] = useState<{ rowId: string; columnKey: string } | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [pdfOpen, setPdfOpen] = useState(false);

  const schedule = store.activeSchedule;
  const activeCounts = store.countsBySchedule.get(schedule.id) ?? { human: 0, pea: 0, drift: 0 };
  const totalStaged = store.stagedChanges.length;

  const filteredSchedules = useMemo(() => {
    return store.schedules.filter((s) => {
      const c = store.countsBySchedule.get(s.id);
      if (facet === "staged") return Boolean(c && (c.human > 0 || c.pea > 0 || c.drift > 0));
      if (facet === "placed") return Boolean(s.sheet);
      if (facet === "attention")
        return s.specStatus !== "aligned" || Boolean(c && (c.drift > 0 || c.pea > 0));
      return true;
    });
  }, [store.schedules, store.countsBySchedule, facet]);

  const rosterNodes = useMemo<readonly Node<RosterItem>[]>(() => {
    const groups = new Map<string, Node<RosterItem>[]>();
    for (const s of filteredSchedules) {
      const groupName = s.inRevit ? s.discipline : "Firm Standard (Not in Project)";
      const bucket = groups.get(groupName) ?? [];
      bucket.push({ key: s.id, item: { kind: "schedule", label: s.shortName, schedule: s } });
      groups.set(groupName, bucket);
    }
    return [...groups.entries()].map(([name, children]) => ({
      key: `group:${name}`,
      item: { kind: "group", label: name },
      children,
    }));
  }, [filteredSchedules]);

  const roster = useCollection<RosterItem>({
    nodes: rosterNodes,
    text: (item) =>
      item.schedule
        ? `${item.schedule.name} ${item.schedule.code} ${item.schedule.sheet ?? ""} ${item.schedule.category}`
        : item.label,
    selected: useMemo(() => new Set([schedule.id]), [schedule.id]),
    onPick: (key) => {
      if (key.startsWith("group:")) return;
      store.setActiveScheduleId(key);
      setActiveCell(null);
      setRowFilter("");
    },
    marks: (item) => {
      const s = item.schedule;
      if (!s) return {};
      const c = store.countsBySchedule.get(s.id);
      return {
        damage: c?.drift ? "drift" : s.specStatus === "missing-params" ? "missing" : null,
        hit: Boolean(c && (c.human > 0 || c.pea > 0)),
      };
    },
  });

  const visibleRows = useMemo(() => {
    const q = rowFilter.trim().toLowerCase();
    if (!q) return schedule.rows;
    return schedule.rows.filter((r) =>
      Object.values(r.values).some((v) => v.toLowerCase().includes(q)),
    );
  }, [schedule.rows, rowFilter]);

  const activeBbox = activeCell?.overlay?.pdfRefId
    ? BBOX_BY_ID.get(activeCell.overlay.pdfRefId)
    : undefined;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <Split
        id="sn-va-outer"
        axis="row"
        sized={{ side: "start", px: 268, max: 420 }}
        startSide={{ floor: 210, fold: "Schedules" }}
        endSide={{ floor: 420 }}
        start={
          <Pane
            id="sn-va-roster"
            title="Schedules"
            help="Press / to filter project and firm-standard schedules"
            body="flush"
            scroll="clip"
            ground="artifact"
          >
            <div className="flex items-center gap-1 border-b border-line px-2 py-1">
              <Switcher<RosterFacet>
                label="Roster filter"
                value={facet}
                onChange={setFacet}
                options={[
                  { value: "all", label: `All (${store.schedules.length})` },
                  { value: "staged", label: "Work" },
                  { value: "placed", label: "Sheets" },
                  { value: "attention", label: "Diff" },
                ]}
              />
            </div>
            <div className="min-h-0 flex-1">
              <List
                of={roster}
                label="Project schedules"
                search={{ label: "Find schedule", placeholder: "Filter by name, code, sheet…" }}
                row={(item) => {
                  const s = item.schedule;
                  if (!s) return { title: item.label };
                  const c = store.countsBySchedule.get(s.id);
                  return {
                    title: (
                      <span className={!s.inRevit ? "text-ink-2 italic" : undefined}>
                        {s.shortName}
                      </span>
                    ),
                    meta: (
                      <span className="inline-flex items-center gap-1 font-mono text-[11px]">
                        {s.sheet && <span className="text-ink-2">{s.sheet}</span>}
                        {s.inRevit && (
                          <span className={s.rows.length === 0 ? "text-ink-mute" : "text-ink-2"}>
                            {s.rows.length}r
                          </span>
                        )}
                      </span>
                    ),
                    trail: (
                      <span className="inline-flex items-center gap-1">
                        {c && c.human > 0 && (
                          <span className="sn-dot" data-on="true" title="Human staged" />
                        )}
                        {c && c.pea > 0 && (
                          <span className="sn-dot" data-tone="pea" title="Pea proposed" />
                        )}
                        {c && c.drift > 0 && (
                          <span className="sn-dot" data-tone="alarm" title="Revit drift" />
                        )}
                        {!s.inRevit && (
                          <span className="sn-dot" data-tone="caution" title="Not in Revit" />
                        )}
                      </span>
                    ),
                  };
                }}
              />
            </div>
          </Pane>
        }
        end={
          <Pane
            id="sn-va-main"
            title={`${schedule.name}${schedule.sheet ? ` · ${schedule.sheet}` : " · Unplaced"}`}
            help="Unified schedule workbench with Live, Spec, and Batch lenses"
            body="flush"
            scroll="clip"
            actions={
              <div className="flex items-center gap-1.5">
                <Switcher<Lens>
                  label="Schedule lens"
                  value={lens}
                  onChange={setLens}
                  options={[
                    { value: "live", label: "Live" },
                    { value: "spec", label: "Spec" },
                    { value: "batch", label: "Batch (27)" },
                  ]}
                />
                <Button
                  kind="quiet"
                  label="Undo"
                  refusal={store.canUndo ? null : "Nothing to undo"}
                  onPress={store.undo}
                />
                <Drawer open={reviewOpen} onOpenChange={setReviewOpen} side="right" modal>
                  <DrawerTrigger data-control={totalStaged > 0 ? "commit" : "framed"}>
                    Review &amp; Write{totalStaged > 0 ? ` (${totalStaged})` : ""}
                  </DrawerTrigger>
                  <DrawerContent>
                    <div className="flex items-center justify-between gap-2 pb-2">
                      <div>
                        <DrawerTitle>Staged Work &amp; Blast Radius</DrawerTitle>
                        <DrawerDescription>
                          Inspect Instance vs. Type impact before committing to Revit.
                        </DrawerDescription>
                      </div>
                      <DrawerClose data-control="quiet">Close</DrawerClose>
                    </div>
                    <div className="min-h-0 flex-1 overflow-auto">
                      <BlastRadiusReview
                        store={store}
                        commandPrefix="va"
                        onJumpToCell={(sId, rowId, columnKey) => {
                          store.setActiveScheduleId(sId);
                          setLens("live");
                          setLanded({ rowId, columnKey });
                          setReviewOpen(false);
                        }}
                      />
                    </div>
                  </DrawerContent>
                </Drawer>
              </div>
            }
          >
            {lens === "live" && (
              <div className="flex min-h-0 flex-1 flex-col">
                {/* Compact view-only toolbar */}
                <div
                  data-ground="artifact"
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-2 py-1"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Input
                      aria-label="Filter rows (view only)"
                      placeholder="Filter rows (view-only)…"
                      value={rowFilter}
                      onChange={(e) => setRowFilter(e.target.value)}
                      className="w-52"
                    />
                    <span className="font-mono text-ink-2">
                      {visibleRows.length}/{schedule.rows.length} rows
                    </span>
                    <Chip>{schedule.isItemized ? "Itemized" : "Grouped"}</Chip>
                    {schedule.columns.some((c) => c.isHidden) && (
                      <Button
                        kind="quiet"
                        label={showHidden ? "Hide formatting cols" : "Show hidden cols"}
                        pressed={showHidden}
                        onPress={() => setShowHidden((v) => !v)}
                      />
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {activeCounts.pea > 0 && (
                      <Button
                        kind="framed"
                        label={`Accept ${activeCounts.pea} Pea`}
                        onPress={() => store.acceptAllPea(schedule.id)}
                      />
                    )}
                    <Button
                      kind="quiet"
                      label="+ Pea proposal"
                      onPress={() => store.simulatePeaProposal(schedule.id)}
                    />
                    <Button
                      kind="quiet"
                      label="+ Revit drift"
                      onPress={() => store.simulateRevitDrift(schedule.id)}
                    />
                  </div>
                </div>

                {/* Live Excel-grade virtualized 2D Grid */}
                <div className="flex min-h-0 flex-1 flex-col p-2 pb-0">
                  <ScheduleGrid
                    schedule={schedule}
                    store={store}
                    rows={visibleRows}
                    showHidden={showHidden}
                    activeCell={activeCell}
                    landed={landed}
                    onActiveCellChange={setActiveCell}
                    emptyExit={
                      rowFilter
                        ? "Clear the view-only filter box above."
                        : "Elements placed in Revit matching this schedule's filters appear here."
                    }
                  />
                </div>

                {/* Fixed Cell Ledger (I4: one fixed home, never a popover at the pointer) */}
                <div
                  data-ground="artifact"
                  className="mt-2 min-h-24 border-t border-line-2 px-3 py-2"
                >
                  {activeCell ? (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-strong">{activeCell.row.tag}</span>
                          <span>· {activeCell.column.label}</span>
                          <span className="font-mono text-ink-mute">
                            ({activeCell.column.paramName})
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
                            {activeCell.column.binding.toUpperCase()}
                            {activeCell.column.binding === "type" &&
                            activeCell.siblingRows.length > 1
                              ? ` · ${activeCell.siblingRows.length} rows`
                              : ""}
                          </Chip>
                          {activeCell.overlay?.stagedBy === "pea" && (
                            <Chip tone="pea">Pea proposal</Chip>
                          )}
                          {activeCell.overlay?.stagedBy === "human" && (
                            <Chip>Staged (unsaved)</Chip>
                          )}
                          {activeCell.overlay?.driftValue && (
                            <Chip tone="alarm">
                              Revit drifted → {activeCell.overlay.driftValue}
                            </Chip>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {activeCell.overlay?.driftValue && (
                            <>
                              <Button
                                kind="framed"
                                label={`Adopt Revit (${activeCell.overlay.driftValue})`}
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
                                store.acceptPeaCell(
                                  schedule.id,
                                  activeCell.row.id,
                                  activeCell.column.key,
                                )
                              }
                            />
                          )}
                          {activeCell.overlay?.stagedBy && (
                            <Button
                              kind="quiet"
                              label="Revert cell"
                              onPress={() =>
                                store.revertCell(
                                  schedule.id,
                                  activeCell.row.id,
                                  activeCell.column.key,
                                )
                              }
                            />
                          )}
                          {activeBbox && (
                            <Popover open={pdfOpen} onOpenChange={setPdfOpen}>
                              <PopoverTrigger data-control="framed">
                                Peek PDF (p.{activeBbox.page})
                              </PopoverTrigger>
                              <PopoverContent
                                side="top"
                                align="end"
                                style={{ inlineSize: "480px" }}
                              >
                                <PdfSubmittalPlate
                                  pdfId={activeBbox.pdfId}
                                  activeBboxId={activeBbox.id}
                                  store={store}
                                  onSelectBbox={(box) => {
                                    setLanded({ rowId: box.rowId, columnKey: box.columnKey });
                                  }}
                                />
                              </PopoverContent>
                            </Popover>
                          )}
                        </div>
                      </div>

                      {activeCell.column.binding === "combined" ? (
                        <CombinedParamEditor
                          scheduleId={schedule.id}
                          row={activeCell.row}
                          column={activeCell.column}
                          store={store}
                        />
                      ) : activeCell.value === "<varies>" ? (
                        <VariesBreakdown
                          scheduleId={schedule.id}
                          row={activeCell.row}
                          column={activeCell.column}
                          store={store}
                        />
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-ink-2">
                          <span>
                            {activeCell.column.binding === "type" &&
                            activeCell.siblingRows.length > 1
                              ? `Type "${activeCell.row.typeName}" — editing mutates ${activeCell.siblingRows.map((r) => r.tag).join(", ")}`
                              : (activeCell.column.readOnlyReason ??
                                activeCell.overlay?.peaReason ??
                                activeCell.overlay?.driftReason ??
                                "Type directly, F2 to edit, Shift+Arrows to select range, Ctrl+C/V for TSV blocks.")}
                          </span>
                          <span className="font-mono text-ink-mute">
                            Base: {activeCell.baseValue || "blank"}
                          </span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-center justify-between text-ink-2">
                      <span>
                        Select any cell to inspect Revit binding, Type blast radius, Combined
                        dimensions, or PDF provenance.
                      </span>
                      <span className="font-mono text-ink-mute">
                        Arrows · Enter/F2 · Shift+Select · Ctrl+C/V TSV
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {lens === "spec" && (
              <div className="flex min-h-0 flex-1 flex-col p-3">
                <SpecBlueprint
                  schedule={schedule}
                  store={store}
                  focusedColumnKey={activeCell?.column.key ?? null}
                />
              </div>
            )}

            {lens === "batch" && (
              <div className="flex min-h-0 flex-1 flex-col p-3">
                <BatchReconciler
                  store={store}
                  onOpenSchedule={(id) => {
                    store.setActiveScheduleId(id);
                    setLens("live");
                  }}
                />
              </div>
            )}
          </Pane>
        }
      />
    </div>
  );
}
