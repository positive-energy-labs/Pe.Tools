import { useMemo, useState } from "react";
import { Pane, Split } from "@pe/ui/pane";
import {
  Combobox,
  ComboboxClear,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxField,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@pe/ui/tactile";
import { Button, Chip, Switcher } from "@pe/ui/write";
import { BlastRadiusReview } from "../components/BlastRadiusReview";
import { CombinedParamEditor } from "../components/CombinedParamEditor";
import { PdfSubmittalPlate } from "../components/PdfSubmittalPlate";
import { ScheduleGrid, type ActiveScheduleCell } from "../components/ScheduleGrid";
import { SpecBlueprint } from "../components/SpecBlueprint";
import { VariesBreakdown } from "../components/VariesBreakdown";
import { BBOX_BY_ID } from "../fixtures/schedules-data";
import type { ScheduleStore } from "../state/use-schedule-store";

type GridMode = "clean" | "type-map" | "audit";
type DeckTab = "pdf" | "spec" | "blast";

/**
 * Variant C — Dual-Plane Companion (Live Matrix + Living Context Deck):
 * Keeps two realities visible side-by-side without toggling modes:
 * Left: Live @pe/ui/grid with Clean / Type Map / Audit lenses.
 * Right: Foldable Companion Deck live-synced to the active cell (PDF Submittal BBox Plate ↔ Spec & $include Linker ↔ Live Blast-Radius Review).
 */
export function VariantC({ store }: { readonly store: ScheduleStore }) {
  const [gridMode, setGridMode] = useState<GridMode>("type-map");
  const [deckTab, setDeckTab] = useState<DeckTab>("pdf");
  const [activeCell, setActiveCell] = useState<ActiveScheduleCell | null>(null);
  const [selectedBboxId, setSelectedBboxId] = useState<string | null>(null);
  const [landed, setLanded] = useState<{ rowId: string; columnKey: string } | null>(null);
  const [showHidden, setShowHidden] = useState(false);

  const schedule = store.activeSchedule;
  const counts = store.countsBySchedule.get(schedule.id) ?? { human: 0, pea: 0, drift: 0 };

  const visibleRows = useMemo(() => {
    if (gridMode !== "audit") return schedule.rows;
    return schedule.rows.filter((row) =>
      schedule.columns.some((col) => {
        const ov = store.getOverlay(schedule.id, row.id, col.key);
        return Boolean(ov?.stagedBy || ov?.driftValue);
      }),
    );
  }, [gridMode, schedule.id, schedule.rows, schedule.columns, store]);

  const syncedBboxId = activeCell?.overlay?.pdfRefId ?? selectedBboxId;
  const activeBbox = syncedBboxId ? BBOX_BY_ID.get(syncedBboxId) : undefined;

  const pickSchedule = (id: string | null) => {
    if (!id) return;
    store.setActiveScheduleId(id);
    setActiveCell(null);
    setSelectedBboxId(null);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Compact Top Schedule Pill Rail */}
      <div
        data-ground="artifact"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-2 py-1"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {["fan", "grd", "awhp", "p"].map((id) => {
            const s = store.schedules.find((x) => x.id === id);
            if (!s) return null;
            const c = store.countsBySchedule.get(id);
            const active = id === schedule.id;
            return (
              <button
                key={id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => pickSchedule(id)}
                className="inline-flex items-center gap-1.5 rounded-(--radius) border border-line px-2 py-0.5 hover:bg-(--hover)"
              >
                <span className={active ? "font-strong" : "text-ink-2"}>{s.code}</span>
                {c && c.pea > 0 && <span className="sn-dot" data-tone="pea" />}
                {c && c.drift > 0 && <span className="sn-dot" data-tone="alarm" />}
              </button>
            );
          })}

          <Combobox
            value={schedule.id}
            onValueChange={(next: string | null) => pickSchedule(next)}
            autoHighlight
          >
            <ComboboxField className="w-56">
              <ComboboxInput aria-label="Switch schedule" placeholder="All 29 schedules…" />
              <ComboboxClear aria-label="Clear">×</ComboboxClear>
              <ComboboxTrigger aria-label="List schedules">▾</ComboboxTrigger>
            </ComboboxField>
            <ComboboxContent sideOffset={4} align="start">
              <ComboboxEmpty>No schedules match.</ComboboxEmpty>
              <ComboboxList>
                {store.schedules.map((s) => (
                  <ComboboxItem key={s.id} value={s.id} label={s.name}>
                    <span className="truncate">{s.name}</span>
                    <span className="font-mono text-[11px] text-ink-2">
                      {s.sheet ?? (s.inRevit ? "unplaced" : "spec")}
                    </span>
                  </ComboboxItem>
                ))}
              </ComboboxList>
            </ComboboxContent>
          </Combobox>

          <Chip>{schedule.sheet ?? "Unplaced"}</Chip>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Switcher<GridMode>
            label="Grid lens"
            value={gridMode}
            onChange={setGridMode}
            options={[
              { value: "clean", label: "Clean" },
              {
                value: "type-map",
                label: "Type Map",
                hint: "Highlights sibling rows sharing a Revit Type when a Type cell is active",
              },
              {
                value: "audit",
                label: `Audit (${counts.human + counts.pea + counts.drift})`,
                hint: "Filter to rows with staged edits, Pea proposals, or Revit drift",
              },
            ]}
          />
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
            label="Undo"
            refusal={store.canUndo ? null : "Nothing to undo"}
            onPress={store.undo}
          />
        </div>
      </div>

      {/* Side-by-Side Live Split: Grid ↔ Living Context Deck */}
      <Split
        id="sn-vc-dual"
        axis="row"
        sized={{ side: "end", px: 460, max: 680 }}
        startSide={{ floor: 420 }}
        endSide={{ floor: 320, fold: "Companion" }}
        start={
          <Pane
            id="sn-vc-grid"
            title={schedule.name}
            help="Live schedule table synced with the Companion Deck on the right"
            body="flush"
            scroll="clip"
            actions={
              <div className="flex items-center gap-1.5">
                {activeCell &&
                  activeCell.column.binding === "type" &&
                  activeCell.siblingRows.length > 1 && (
                    <Chip tone="caution">
                      TYPE blast: {activeCell.siblingRows.map((r) => r.tag).join(", ")}
                    </Chip>
                  )}
                <Button
                  kind="quiet"
                  label="+ Pea"
                  onPress={() => store.simulatePeaProposal(schedule.id)}
                />
                <Button
                  kind="quiet"
                  label="+ Drift"
                  onPress={() => store.simulateRevitDrift(schedule.id)}
                />
              </div>
            }
          >
            <div className="flex min-h-0 flex-1 flex-col p-2">
              <ScheduleGrid
                schedule={schedule}
                store={store}
                rows={visibleRows}
                showHidden={showHidden}
                showTypeMarkers={gridMode !== "clean"}
                highlightTypeSiblings={gridMode === "type-map"}
                activeCell={activeCell}
                landed={landed}
                onActiveCellChange={(cell) => {
                  setActiveCell(cell);
                  if (cell?.overlay?.pdfRefId) setSelectedBboxId(cell.overlay.pdfRefId);
                }}
                emptyExit={
                  gridMode === "audit"
                    ? "Switch from Audit back to Type Map or Clean to see all rows."
                    : "Add elements to Revit or switch schedule."
                }
              />
            </div>

            {/* Contextual inline drawer ONLY when editing Combined Params, <varies>, or Drift */}
            {activeCell &&
              (activeCell.column.binding === "combined" ||
                activeCell.value === "<varies>" ||
                Boolean(activeCell.overlay?.driftValue)) && (
                <div data-ground="artifact" className="border-t border-line-2 px-3 py-2">
                  {activeCell.column.binding === "combined" ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono font-strong">
                        {activeCell.row.tag} · {activeCell.column.label} (constituents)
                      </span>
                      <CombinedParamEditor
                        scheduleId={schedule.id}
                        row={activeCell.row}
                        column={activeCell.column}
                        store={store}
                        compact
                      />
                    </div>
                  ) : activeCell.value === "<varies>" ? (
                    <VariesBreakdown
                      scheduleId={schedule.id}
                      row={activeCell.row}
                      column={activeCell.column}
                      store={store}
                    />
                  ) : activeCell.overlay?.driftValue ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span data-tone="alarm" className="font-mono">
                        Drift on {activeCell.row.tag} · {activeCell.column.label}: Revit holds{" "}
                        {activeCell.overlay.driftValue}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <Button
                          kind="framed"
                          label={`Adopt ${activeCell.overlay.driftValue}`}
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
                          label="Overwrite Revit"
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
          </Pane>
        }
        end={
          <Pane
            id="sn-vc-deck"
            title="Context Deck"
            help="Live-linked PDF provenance, Spec $include ownership, and Blast-Radius review"
            ground="artifact"
            scroll="auto"
            actions={
              <Switcher<DeckTab>
                label="Companion deck tab"
                value={deckTab}
                onChange={setDeckTab}
                options={[
                  { value: "pdf", label: "PDF BBox" },
                  { value: "spec", label: "Spec Link" },
                  { value: "blast", label: `Review (${store.stagedChanges.length})` },
                ]}
              />
            }
          >
            <div className="sn-contain-region flex flex-col gap-3">
              {deckTab === "pdf" && (
                <PdfSubmittalPlate
                  pdfId={activeBbox?.pdfId ?? schedule.pdfIds[0] ?? null}
                  activeBboxId={activeBbox?.id ?? null}
                  store={store}
                  onSelectBbox={(box) => {
                    setSelectedBboxId(box.id);
                    setLanded({ rowId: box.rowId, columnKey: box.columnKey });
                  }}
                />
              )}

              {deckTab === "spec" && (
                <SpecBlueprint
                  schedule={schedule}
                  store={store}
                  focusedColumnKey={activeCell?.column.key ?? null}
                  layout="stacked"
                />
              )}

              {deckTab === "blast" && (
                <BlastRadiusReview
                  store={store}
                  commandPrefix="vc"
                  onJumpToCell={(sId, rowId, columnKey) => {
                    store.setActiveScheduleId(sId);
                    setLanded({ rowId, columnKey });
                  }}
                />
              )}
            </div>
          </Pane>
        }
      />
    </div>
  );
}
