import { useMemo, useState } from "react";
import { JsonEditor, type Problem } from "@pe/ui/editor";
import { Pane, Section, Split } from "@pe/ui/pane";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
  Sortable,
} from "@pe/ui/tactile";
import { Button, Chip, Input, Switcher } from "@pe/ui/write";
import { BlastRadiusReview } from "../components/BlastRadiusReview";
import { CombinedParamEditor } from "../components/CombinedParamEditor";
import { PdfSubmittalPlate } from "../components/PdfSubmittalPlate";
import { ScheduleGrid, type ActiveScheduleCell } from "../components/ScheduleGrid";
import { VariesBreakdown } from "../components/VariesBreakdown";
import { BBOX_BY_ID, FRAGMENT_BY_ID, SPEC_FRAGMENTS } from "../fixtures/schedules-data";
import { SCHEDULE_SPEC_SCHEMA, scheduleSpecOptions } from "../fixtures/spec-schema";
import type { ScheduleDataset, ScheduleSpecDoc } from "../fixtures/types";
import type { ScheduleStore } from "../state/use-schedule-store";

type AtlasView = "atlas" | "pipeline" | "ripple";

/**
 * Variant D — Atlas & Pipeline (Bold / Boundary-Pushing):
 * Treats Schedules as a project-wide composable parameter system instead of isolated tabs:
 * 1. Cross-Schedule Atlas: 29-schedule × 5-fragment cartography matrix with inline live preview sheet.
 * 2. Visual Spec Pipeline: Horizontal $include composer + Live Revit Filter Funnel + Combined-Param X-Ray.
 * 3. Cross-Schedule Ripple Sheet: Full grid with Cross-Schedule Type Ripple strip showing every other
 *    schedule affected by editing a Type parameter.
 */
export function VariantD({ store }: { readonly store: ScheduleStore }) {
  const [view, setView] = useState<AtlasView>("atlas");
  const [atlasQuery, setAtlasQuery] = useState("");
  const [fragmentFilter, setFragmentFilter] = useState<string | null>(null);
  const [activeCell, setActiveCell] = useState<ActiveScheduleCell | null>(null);
  const [landed, setLanded] = useState<{ rowId: string; columnKey: string } | null>(null);
  const [showJsonDrawer, setShowJsonDrawer] = useState(false);
  const [showReviewDrawer, setShowReviewDrawer] = useState(false);
  const [jsonProblems, setJsonProblems] = useState<readonly Problem[]>([]);
  const [showHidden, setShowHidden] = useState(false);

  const schedule = store.activeSchedule;
  const jsonText = store.specJsonBySchedule[schedule.id] ?? JSON.stringify(schedule.spec, null, 2);

  const atlasSchedules = useMemo(() => {
    const q = atlasQuery.trim().toLowerCase();
    return store.schedules.filter((s) => {
      if (fragmentFilter && !s.fragments.includes(fragmentFilter)) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.code.toLowerCase().includes(q) ||
        (s.sheet ?? "").toLowerCase().includes(q) ||
        s.specStatus.includes(q)
      );
    });
  }, [store.schedules, atlasQuery, fragmentFilter]);

  const parsedSpec = useMemo<ScheduleSpecDoc | null>(() => {
    try {
      return JSON.parse(jsonText) as ScheduleSpecDoc;
    } catch {
      return null;
    }
  }, [jsonText]);

  const combinedCols = useMemo(
    () => schedule.columns.filter((c) => c.binding === "combined"),
    [schedule.columns],
  );

  const activeBbox = activeCell?.overlay?.pdfRefId
    ? BBOX_BY_ID.get(activeCell.overlay.pdfRefId)
    : undefined;

  const missingCount = store.schedules.filter((s) => !s.inRevit).length;
  const driftedCount = store.schedules.filter((s) => s.specStatus === "drifted").length;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Cartographic Instrument Header */}
      <div
        data-ground="artifact"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-line-2 px-3 py-1.5"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Switcher<AtlasView>
            label="Cartography mode"
            value={view}
            onChange={setView}
            options={[
              { value: "atlas", label: `Atlas (${store.schedules.length})` },
              { value: "pipeline", label: "Visual Pipeline" },
              { value: "ripple", label: `Ripple Sheet · ${schedule.code}` },
            ]}
          />
          <span className="font-mono text-ink-2">
            {schedule.name}
            {schedule.sheet ? ` · ${schedule.sheet}` : ""}
          </span>
          {missingCount > 0 && <Chip tone="caution">{missingCount} missing in Revit</Chip>}
          {driftedCount > 0 && <Chip tone="caution">{driftedCount} spec drift</Chip>}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            kind="quiet"
            label="Undo"
            refusal={store.canUndo ? null : "Nothing to undo"}
            onPress={store.undo}
          />
          <Drawer open={showReviewDrawer} onOpenChange={setShowReviewDrawer} side="right" modal>
            <DrawerTrigger data-control={store.stagedChanges.length > 0 ? "commit" : "framed"}>
              Commit Work ({store.stagedChanges.length})
            </DrawerTrigger>
            <DrawerContent style={{ inlineSize: "min(540px, 92vw)" }}>
              <div className="flex items-center justify-between gap-2 border-b border-line pb-2">
                <div>
                  <DrawerTitle>Project-Wide Schedule Work</DrawerTitle>
                  <DrawerDescription>
                    Type blast radius &amp; cross-schedule impact across all open schedules.
                  </DrawerDescription>
                </div>
                <DrawerClose data-control="quiet">Close</DrawerClose>
              </div>
              <div className="mt-2 min-h-0 flex-1 overflow-auto">
                <BlastRadiusReview
                  store={store}
                  commandPrefix="vd"
                  onJumpToCell={(sId, rowId, columnKey) => {
                    store.setActiveScheduleId(sId);
                    setView("ripple");
                    setLanded({ rowId, columnKey });
                    setShowReviewDrawer(false);
                  }}
                />
              </div>
            </DrawerContent>
          </Drawer>
        </div>
      </div>

      {/* MODE 1: Cross-Schedule Cartography Atlas + Live Split Sheet */}
      {view === "atlas" && (
        <Split
          id="sn-vd-atlas"
          axis="column"
          sized={{ side: "start", px: 320, max: 540 }}
          startSide={{ floor: 180 }}
          endSide={{ floor: 200 }}
          start={
            <Pane
              id="sn-vd-matrix"
              title="Project Schedule Atlas · Schedules × $include Fragments"
              help="Click any fragment column header to filter schedules sharing that fragment; click any schedule to edit below"
              body="flush"
              scroll="clip"
              actions={
                <div className="flex items-center gap-1.5">
                  <Input
                    aria-label="Filter schedule atlas"
                    placeholder="Filter 29 schedules…"
                    value={atlasQuery}
                    onChange={(e) => setAtlasQuery(e.target.value)}
                    className="w-44"
                  />
                  {fragmentFilter && (
                    <Button
                      kind="quiet"
                      label={`Clear: ${fragmentFilter}`}
                      onPress={() => setFragmentFilter(null)}
                    />
                  )}
                  <Button
                    kind="framed"
                    label="Batch-Create Missing"
                    refusal={missingCount === 0 ? "All batch schedules exist in Revit" : null}
                    onPress={() =>
                      store.runBatchApply(
                        store.schedules
                          .filter((s) => !s.inRevit || s.specStatus === "drifted")
                          .map((s) => `MechEquip\\${s.code}.json`),
                      )
                    }
                  />
                </div>
              }
            >
              <div className="min-h-0 flex-1 overflow-auto">
                <table className="w-full border-collapse text-left">
                  <thead className="sticky top-0 z-10 bg-(--artifact) text-ink-2">
                    <tr className="border-b border-line-2">
                      <th className="px-2 py-1">Schedule</th>
                      <th className="px-2 py-1 font-mono">Sheet</th>
                      <th className="px-2 py-1 text-right font-mono">Rows</th>
                      {SPEC_FRAGMENTS.map((frag) => {
                        const active = fragmentFilter === frag.id;
                        return (
                          <th key={frag.id} className="px-1.5 py-1 text-center font-mono">
                            <button
                              type="button"
                              aria-pressed={active}
                              onClick={() => setFragmentFilter(active ? null : frag.id)}
                              className="rounded-(--radius) border border-transparent px-1 py-0.5 hover:border-line-2"
                              data-hint={`Filter schedules using $include ${frag.label}`}
                            >
                              {frag.shortLabel}
                            </button>
                          </th>
                        );
                      })}
                      <th className="px-2 py-1">Work</th>
                      <th className="px-2 py-1">Spec Sync</th>
                      <th className="px-2 py-1 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {atlasSchedules.map((s) => (
                      <AtlasRow
                        key={s.id}
                        schedule={s}
                        selected={s.id === schedule.id}
                        counts={store.countsBySchedule.get(s.id)}
                        onSelect={() => {
                          store.setActiveScheduleId(s.id);
                          setActiveCell(null);
                        }}
                        onOpenFull={() => {
                          store.setActiveScheduleId(s.id);
                          setView("ripple");
                        }}
                        onOpenPipeline={() => {
                          store.setActiveScheduleId(s.id);
                          setView("pipeline");
                        }}
                        onReconcile={() => store.reconcileScheduleSpec(s.id)}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            </Pane>
          }
          end={
            <Pane
              id="sn-vd-preview"
              title={`Live Sheet · ${schedule.name}`}
              help="Edit cells directly below the Atlas, or expand to Ripple Sheet"
              body="flush"
              scroll="clip"
              actions={
                <div className="flex items-center gap-1.5">
                  <Button
                    kind="quiet"
                    label="Visual Pipeline"
                    onPress={() => setView("pipeline")}
                  />
                  <Button
                    kind="framed"
                    label="Expand Ripple Sheet ↗"
                    onPress={() => setView("ripple")}
                  />
                </div>
              }
            >
              <div className="flex min-h-0 flex-1 flex-col p-2">
                <ScheduleGrid
                  schedule={schedule}
                  store={store}
                  rows={schedule.rows}
                  activeCell={activeCell}
                  landed={landed}
                  onActiveCellChange={setActiveCell}
                />
              </div>
            </Pane>
          }
        />
      )}

      {/* MODE 2: Visual Spec Pipeline + Filter Funnel + Combined Param X-Ray */}
      {view === "pipeline" && (
        <Pane
          id="sn-vd-pipeline"
          title={`Visual Spec Pipeline · ${schedule.name}`}
          help="Compose $include fragments visually, trace Revit filters, and inspect hidden formatting columns"
          scroll="auto"
          actions={
            <div className="flex items-center gap-1.5">
              <Button
                kind="framed"
                label="Capture Revit"
                onPress={() => store.captureFromRevit(schedule.id)}
              />
              <Button
                kind="commit"
                label={schedule.inRevit ? "Reconcile to Revit" : "Create in Revit"}
                refusal={
                  jsonProblems.length > 0 ? `Fix ${jsonProblems.length} JSON error(s)` : null
                }
                onPress={() => store.reconcileScheduleSpec(schedule.id)}
              />
              <Drawer open={showJsonDrawer} onOpenChange={setShowJsonDrawer} side="right" modal>
                <DrawerTrigger data-control="framed">Raw JSON Editor</DrawerTrigger>
                <DrawerContent style={{ inlineSize: "min(620px, 92vw)" }}>
                  <div className="flex items-center justify-between gap-2 border-b border-line pb-2">
                    <div>
                      <DrawerTitle>{schedule.code}.json — Schema-Validated Source</DrawerTitle>
                      <DrawerDescription>
                        Bi-directionally synced with the Visual Pipeline.
                      </DrawerDescription>
                    </div>
                    <DrawerClose data-control="quiet">Close</DrawerClose>
                  </div>
                  <div className="mt-2 min-h-0 flex-1 overflow-auto rounded-(--radius) border border-line">
                    <JsonEditor
                      aria-label="Raw schedule spec JSON"
                      value={jsonText}
                      onChange={(t) => store.setSpecJson(schedule.id, t)}
                      schema={SCHEDULE_SPEC_SCHEMA}
                      options={scheduleSpecOptions}
                      onProblems={setJsonProblems}
                    />
                  </div>
                </DrawerContent>
              </Drawer>
            </div>
          }
        >
          <div className="mx-auto flex w-full max-w-6xl flex-col gap-4">
            {/* Step 1: Revit Element Filter Funnel */}
            <Section
              label="1 · Revit Category → Filter Funnel"
              aside={
                <span className="font-mono text-ink-2">
                  {schedule.rows.length} of {schedule.categoryElementTotal} {schedule.category}
                </span>
              }
            >
              <div className="flex flex-wrap items-center gap-2 rounded-(--radius) border border-line bg-(--artifact) p-2.5">
                <div className="rounded-(--radius) border border-line-2 bg-(--page) px-2.5 py-1.5">
                  <div className="caps text-[10px] text-ink-2">Category Source</div>
                  <div className="font-strong">{schedule.category}</div>
                  <div className="font-mono text-ink-2">
                    {schedule.categoryElementTotal} model elements
                  </div>
                </div>

                {(parsedSpec?.Filters ?? []).map((flt, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <span className="font-mono text-ink-mute">→</span>
                    <div className="rounded-(--radius) border border-line bg-(--page) px-2.5 py-1.5 font-mono">
                      <div className="text-[10px] text-ink-2">{flt.FieldName}</div>
                      <div>
                        <span className="text-ink-mute">{flt.FilterType}</span> &quot;{flt.Value}
                        &quot;
                      </div>
                    </div>
                  </div>
                ))}

                <span className="font-mono text-ink-mute">→</span>
                <div className="rounded-(--radius) border border-line-2 bg-(--page) px-2.5 py-1.5">
                  <div className="caps text-[10px] text-ink-2">
                    {schedule.isItemized ? "Itemized Output" : "Grouped Output"}
                  </div>
                  <div className="font-mono font-strong">
                    {schedule.rows.length} rows ·{" "}
                    {schedule.rows.reduce((s, r) => s + r.elementCount, 0)} elements
                  </div>
                  <div className="font-mono text-ink-2">{schedule.viewTemplate}</div>
                </div>
              </div>
            </Section>

            {/* Step 2: Composable $include Column Pipeline */}
            <Section
              label="2 · Composable $include Column Pipeline (drag to reorder column blocks)"
              aside={
                <span className="font-mono text-ink-2">{schedule.columns.length} total cols</span>
              }
            >
              <div className="sn-grid-pipe">
                <div className="rounded-(--radius) border border-line bg-(--artifact) p-2">
                  <div className="caps mb-1.5 text-[10px] text-ink-2">
                    Fragment Order ($include)
                  </div>
                  <Sortable
                    label="Reorder schedule fragments"
                    value={schedule.fragments}
                    onValueChange={(next) => store.reorderSpecFragments(schedule.id, next)}
                  >
                    {(id, idx) => {
                      const frag = FRAGMENT_BY_ID.get(id);
                      return (
                        <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                          <span className="truncate font-strong">
                            <span className="mr-1.5 font-mono text-ink-mute">{idx + 1}</span>
                            {frag?.label ?? id}
                          </span>
                          <span className="font-mono text-ink-2">{frag?.fields.length ?? 0}c</span>
                        </div>
                      );
                    }}
                  </Sortable>
                </div>

                {/* Resolved Column Strip */}
                <div className="flex flex-wrap content-start gap-1.5 rounded-(--radius) border border-line bg-(--page) p-2.5">
                  {schedule.columns
                    .filter((c) => !c.isHidden)
                    .map((col) => (
                      <div
                        key={col.key}
                        className="flex flex-col gap-0.5 rounded-(--radius) border border-line bg-(--artifact) px-2 py-1"
                      >
                        <div className="flex items-center gap-1.5">
                          <span className="font-strong">{col.label}</span>
                          <span className="sn-col-mark" data-bind={col.binding}>
                            {col.binding === "type"
                              ? "T"
                              : col.binding === "combined"
                                ? "×"
                                : col.binding === "calculated"
                                  ? "fx"
                                  : col.binding === "system"
                                    ? "Σ"
                                    : "I"}
                          </span>
                        </div>
                        <div className="font-mono text-[10px] text-ink-2">{col.paramName}</div>
                        <div className="font-mono text-[10px] text-ink-mute">
                          {col.fragmentSource ? `$include:${col.fragmentSource}` : "inline"}
                          {col.headerGroup ? ` · [${col.headerGroup}]` : ""}
                        </div>
                      </div>
                    ))}
                </div>
              </div>
            </Section>

            {/* Step 3: Combined Parameter & Hidden Formatting X-Ray */}
            {combinedCols.length > 0 && (
              <Section label="3 · Combined Parameter & Hidden Formatting X-Ray">
                <div className="sn-grid-3">
                  {combinedCols.map((col) => (
                    <div
                      key={col.key}
                      data-ground="artifact"
                      className="flex flex-col gap-1.5 rounded-(--radius) p-2.5"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-strong">{col.label}</span>
                        <Chip>visible combined</Chip>
                      </div>
                      <div className="grid gap-1 border-t border-line pt-1.5 font-mono text-[11px]">
                        {(col.combinedParts ?? []).map((p) => (
                          <div key={p.paramName} className="flex items-center justify-between">
                            <span className="text-ink-2">↳ {p.paramName}</span>
                            <Chip dashed>hidden · {p.unit}</Chip>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </Section>
            )}

            {schedule.specDiffs.length > 0 && (
              <Section label="Preflight Warnings vs. Open Revit Project">
                <div className="grid gap-1.5">
                  {schedule.specDiffs.map((d, i) => (
                    <div
                      key={i}
                      data-ground="artifact"
                      data-damage={d.severity === "alarm" ? "missing" : undefined}
                      className="flex items-center justify-between gap-2 rounded-(--radius) p-2"
                    >
                      <div>
                        <span className="font-mono font-strong">{d.field}</span>
                        <span className="ml-2 text-ink-2">{d.detail}</span>
                      </div>
                      <Chip tone={d.severity === "alarm" ? "alarm" : "caution"}>{d.kind}</Chip>
                    </div>
                  ))}
                </div>
              </Section>
            )}
          </div>
        </Pane>
      )}

      {/* MODE 3: Cross-Schedule Ripple Live Sheet */}
      {view === "ripple" && (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Cross-Schedule Type Ripple Strip */}
          <div
            data-ground="artifact"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-line-2 px-3 py-1.5"
          >
            <div className="flex flex-wrap items-center gap-2">
              {activeCell ? (
                <>
                  <span className="font-mono font-strong">
                    {activeCell.row.tag} · {activeCell.column.label}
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
                    {activeCell.column.binding === "type"
                      ? ` · ${activeCell.siblingRows.length} rows here`
                      : ""}
                  </Chip>
                  {(activeCell.column.crossSchedules?.length ?? 0) > 0 ? (
                    <span className="font-mono text-ink-2">
                      Cross-schedule ripple →{" "}
                      <strong className="text-ink">
                        {activeCell.column.crossSchedules!.join(" · ")}
                      </strong>
                    </span>
                  ) : (
                    <span className="text-ink-2">Local to {schedule.shortName}</span>
                  )}
                </>
              ) : (
                <span className="text-ink-2">
                  Select a Type-bound column (e.g. Manufacturer, Motor HP, Voltage, Weight) to see
                  cross-schedule ripple across the project.
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {schedule.columns.some((c) => c.isHidden) && (
                <Button
                  kind="quiet"
                  label={showHidden ? "Hide hidden" : "Hidden cols"}
                  pressed={showHidden}
                  onPress={() => setShowHidden((v) => !v)}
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

          <div className="flex min-h-0 flex-1 flex-col p-2">
            <ScheduleGrid
              schedule={schedule}
              store={store}
              rows={schedule.rows}
              showHidden={showHidden}
              activeCell={activeCell}
              landed={landed}
              onActiveCellChange={setActiveCell}
            />
          </div>

          {/* Inline Combined / Varies / PDF Quick Bar when active */}
          {activeCell &&
            (activeCell.column.binding === "combined" ||
              activeCell.value === "<varies>" ||
              Boolean(activeBbox) ||
              Boolean(activeCell.overlay?.driftValue)) && (
              <div data-ground="artifact" className="border-t border-line-2 px-3 py-2">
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
                ) : activeBbox ? (
                  <div className="sn-grid-pdf-bar">
                    <div className="flex flex-col justify-center gap-1">
                      <div className="font-mono font-strong">{activeBbox.label}</div>
                      <div className="text-ink-2">{activeBbox.excerpt}</div>
                    </div>
                    <PdfSubmittalPlate
                      pdfId={activeBbox.pdfId}
                      activeBboxId={activeBbox.id}
                      store={store}
                      onSelectBbox={(b) => setLanded({ rowId: b.rowId, columnKey: b.columnKey })}
                    />
                  </div>
                ) : activeCell.overlay?.driftValue ? (
                  <div className="flex items-center justify-between gap-2">
                    <span data-tone="alarm" className="font-mono">
                      Revit drifted to {activeCell.overlay.driftValue} (staged: {activeCell.value})
                    </span>
                    <div className="flex items-center gap-1.5">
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
                    </div>
                  </div>
                ) : null}
              </div>
            )}
        </div>
      )}
    </div>
  );
}

function AtlasRow({
  schedule,
  selected,
  counts,
  onSelect,
  onOpenFull,
  onOpenPipeline,
  onReconcile,
}: {
  schedule: ScheduleDataset;
  selected: boolean;
  counts?: { human: number; pea: number; drift: number };
  onSelect: () => void;
  onOpenFull: () => void;
  onOpenPipeline: () => void;
  onReconcile: () => void;
}) {
  return (
    <tr
      aria-selected={selected}
      onClick={onSelect}
      onDoubleClick={onOpenFull}
      className="cursor-pointer border-b border-line hover:bg-(--hover)"
    >
      <td className="px-2 py-1">
        <span className={schedule.inRevit ? "font-strong" : "text-ink-2 italic"}>
          {schedule.name}
        </span>
      </td>
      <td className="px-2 py-1 font-mono text-ink-2">{schedule.sheet ?? "—"}</td>
      <td className="px-2 py-1 text-right font-mono">
        {schedule.inRevit ? schedule.rows.length : "—"}
      </td>
      {SPEC_FRAGMENTS.map((frag) => (
        <td key={frag.id} className="px-1.5 py-1 text-center">
          <span
            className="sn-dot"
            data-on={schedule.fragments.includes(frag.id) ? "true" : undefined}
          />
        </td>
      ))}
      <td className="px-2 py-1">
        <span className="inline-flex items-center gap-1 font-mono text-[11px]">
          {counts && counts.human > 0 && <Chip>{counts.human}h</Chip>}
          {counts && counts.pea > 0 && <Chip tone="pea">{counts.pea}p</Chip>}
          {counts && counts.drift > 0 && <Chip tone="alarm">{counts.drift}d</Chip>}
          {(!counts || (counts.human === 0 && counts.pea === 0 && counts.drift === 0)) && (
            <span className="text-ink-mute">—</span>
          )}
        </span>
      </td>
      <td className="px-2 py-1">
        <Chip
          tone={
            schedule.specStatus === "aligned"
              ? "done"
              : schedule.specStatus === "missing-params"
                ? "alarm"
                : "caution"
          }
        >
          {schedule.specStatus}
        </Chip>
      </td>
      <td className="px-2 py-1 text-right" onClick={(e) => e.stopPropagation()}>
        <span className="inline-flex items-center gap-1">
          <Button kind="quiet" label="Pipe" onPress={onOpenPipeline} />
          {schedule.specStatus !== "aligned" && (
            <Button
              kind="framed"
              label={schedule.inRevit ? "Sync" : "Create"}
              onPress={onReconcile}
            />
          )}
        </span>
      </td>
    </tr>
  );
}
