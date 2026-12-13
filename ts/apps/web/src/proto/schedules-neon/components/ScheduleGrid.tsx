import { useCallback, useMemo } from "react";
import {
  Grid,
  type GridActiveCell,
  type GridBand,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
} from "@pe/ui/grid";
import { Empty } from "@pe/ui/write";
import type { ScheduleColumnDef, ScheduleDataset, ScheduleRowModel } from "../fixtures/types";
import type { ScheduleStore } from "../state/use-schedule-store";

export interface ActiveScheduleCell {
  readonly row: ScheduleRowModel;
  readonly column: ScheduleColumnDef;
  readonly value: string;
  readonly baseValue: string;
  readonly overlay: ReturnType<ScheduleStore["getOverlay"]>;
  readonly siblingRows: readonly ScheduleRowModel[];
}

interface ScheduleGridProps {
  readonly schedule: ScheduleDataset;
  readonly store: ScheduleStore;
  readonly rows: readonly ScheduleRowModel[];
  readonly showHidden?: boolean;
  readonly showTypeMarkers?: boolean;
  readonly highlightTypeSiblings?: boolean;
  readonly activeCell?: ActiveScheduleCell | null;
  readonly landed?: { readonly rowId: string; readonly columnKey: string } | null;
  readonly height?: number | string;
  readonly onActiveCellChange?: (cell: ActiveScheduleCell | null) => void;
  readonly emptyExit?: string;
}

const BINDING_BADGE: Partial<
  Record<ScheduleColumnDef["binding"], { glyph: string; title: string }>
> = {
  type: { glyph: "T", title: "Type parameter — edits affect all instances of this Revit Type" },
  combined: { glyph: "×", title: "Combined parameter — edit constituent dimensions" },
  calculated: { glyph: "fx", title: "Calculated formula — read-only" },
  system: { glyph: "Σ", title: "System computed — read-only" },
};

export function ScheduleGrid({
  schedule,
  store,
  rows,
  showHidden = false,
  showTypeMarkers = true,
  highlightTypeSiblings = true,
  activeCell = null,
  landed = null,
  height = "100%",
  onActiveCellChange,
  emptyExit = "Clear local filter or add elements in Revit.",
}: ScheduleGridProps) {
  const visibleColumns = useMemo(
    () => schedule.columns.filter((c) => showHidden || !c.isHidden),
    [schedule.columns, showHidden],
  );

  const colDefByKey = useMemo(
    () => new Map(visibleColumns.map((c) => [c.key, c])),
    [visibleColumns],
  );

  const gridColumns = useMemo<readonly GridColumn<ScheduleRowModel>[]>(() => {
    return visibleColumns.map((col) => {
      const badge = showTypeMarkers ? BINDING_BADGE[col.binding] : undefined;
      return {
        key: col.key,
        label: col.label,
        width: col.width,
        unit: col.unit,
        kind: col.kind,
        pinned: col.pinned,
        editable: col.binding === "instance" || col.binding === "type",
        head: (
          <div className="sn-col-head">
            <span className="truncate">
              {col.label}
              {col.unit ? <span className="text-ink-mute"> ({col.unit})</span> : null}
            </span>
            {badge && (
              <span
                className="sn-col-mark"
                data-bind={col.binding}
                aria-label={badge.title}
                data-hint={badge.title}
              >
                {badge.glyph}
              </span>
            )}
          </div>
        ),
      };
    });
  }, [visibleColumns, showTypeMarkers]);

  const bands = useMemo<readonly GridBand[] | undefined>(() => {
    const out: GridBand[] = [];
    let i = 0;
    while (i < visibleColumns.length) {
      const group = visibleColumns[i]!.headerGroup;
      if (!group) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < visibleColumns.length && visibleColumns[j + 1]!.headerGroup === group) {
        j++;
      }
      out.push({
        key: `${group}-${i}`,
        from: i,
        to: j,
        node: <span className="caps text-[10px] text-ink-2">{group}</span>,
      });
      i = j + 1;
    }
    return out.length > 0 ? out : undefined;
  }, [visibleColumns]);

  const getCell = useCallback(
    (row: ScheduleRowModel, col: GridColumn<ScheduleRowModel>): GridCellData => {
      const def = colDefByKey.get(col.key);
      if (!def) return { value: "" };
      const ov = store.getOverlay(schedule.id, row.id, def.key);
      const value = store.getDisplayValue(schedule.id, row, def);
      const editable = def.binding === "instance" || def.binding === "type";

      let hint: string | undefined;
      if (ov?.driftValue) {
        hint = `Model drift: Revit now holds ${ov.driftValue}${def.unit ? ` ${def.unit}` : ""}`;
      } else if (ov?.stagedBy === "pea") {
        hint = ov.peaReason ?? `Pea proposed ${value}`;
      } else if (ov?.stagedBy === "human") {
        hint =
          def.binding === "type"
            ? `Staged Type edit · affects all ${row.typeName} rows`
            : "Staged by you (unsaved)";
      } else if (def.readOnlyReason) {
        hint = def.readOnlyReason;
      } else if (value === "<varies>") {
        hint = `Grouped row (${row.elementCount} instances vary) — inspect or bulk-set below`;
      } else if (def.binding === "type") {
        hint = `Type parameter (${row.typeName}) · edits propagate to sibling rows`;
      }

      const trail = ov?.pdfRefId ? (
        <span
          data-tone="pea"
          className="font-mono text-[10px] opacity-80"
          aria-label="Grounded in PDF submittal"
        >
          PDF
        </span>
      ) : value === "<varies>" ? (
        <span className="font-mono text-[10px] text-ink-mute">×{row.elementCount}</span>
      ) : undefined;

      return {
        value,
        stagedBy: ov?.stagedBy,
        drift: ov?.driftValue ? { value: ov.driftValue, holder: "Revit" } : null,
        editable,
        hint,
        trail,
      };
    },
    [colDefByKey, schedule.id, store],
  );

  const handleCommit = useCallback(
    (edits: readonly GridCellEdit[]) => {
      store.stageEdits(schedule.id, edits, "human");
    },
    [schedule.id, store],
  );

  const handleActiveChange = useCallback(
    (active: GridActiveCell<ScheduleRowModel> | null) => {
      if (!onActiveCellChange) return;
      if (!active) {
        onActiveCellChange(null);
        return;
      }
      const def = colDefByKey.get(active.column.key);
      if (!def) {
        onActiveCellChange(null);
        return;
      }
      onActiveCellChange({
        row: active.row,
        column: def,
        value: store.getDisplayValue(schedule.id, active.row, def),
        baseValue: store.getBaseValue(schedule.id, active.row, def),
        overlay: store.getOverlay(schedule.id, active.row.id, def.key),
        siblingRows: store.getSiblingRows(schedule, active.row),
      });
    },
    [colDefByKey, onActiveCellChange, schedule, store],
  );

  const activeTypeKey =
    highlightTypeSiblings &&
    activeCell &&
    (activeCell.column.binding === "type" || activeCell.column.binding === "combined") &&
    activeCell.siblingRows.length > 1
      ? activeCell.row.typeKey
      : null;

  const rowAttrs = useCallback(
    (row: ScheduleRowModel): Readonly<Record<`data-${string}`, string | undefined>> => ({
      "data-sn-type-sibling": activeTypeKey && row.typeKey === activeTypeKey ? "true" : undefined,
      "data-sn-tag": row.tag,
    }),
    [activeTypeKey],
  );

  return (
    <div className="sn-grid-host flex min-h-0 min-w-0 flex-1 flex-col">
      <Grid
        ariaLabel={schedule.name}
        columns={gridColumns}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={getCell}
        onCommit={handleCommit}
        refusal={store.refusal}
        bands={bands}
        landed={landed}
        rowAttrs={rowAttrs}
        onActiveCellChange={handleActiveChange}
        height={height}
        empty={
          <Empty story={schedule.rows.length === 0 ? "scope" : "filter"} exit={emptyExit}>
            {schedule.rows.length === 0
              ? `${schedule.name} has 0 elements in Revit.`
              : "No rows match the active view filter."}
          </Empty>
        }
      />
    </div>
  );
}
