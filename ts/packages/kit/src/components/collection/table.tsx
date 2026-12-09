/**
 * MasterTable (`Table`), `TableFrame`, `ReadCell`, `verdictInk`, and `CellNavigationProvider`
 * built directly on the unified TanStack Table v9 + Virtual core (`engine.ts`).
 */
import {
  useTable,
  type CellSelectionState,
  type ColumnDef,
  type ColumnPinningState,
  type ColumnSizingState,
  type GroupingState,
  type RowData,
  type SortingState,
  type VisibilityState,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronRight, Search, X } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useScopeKeys } from "../../keys";
import { tokenRef, type Tone } from "../../lib/token";
import { cn, focusQuiet } from "../../lib/utils";
import type { Ref } from "../lang/attention";
import { Button } from "../lang/button";
import { CELL_STATE_ORDER, CellHost, StateCell, cellFactsText, cellStateLabel } from "../lang/cell";
import { land } from "../lang/land";
import { OutcomeLine } from "../lang/outcome";
import { rowRevit, rowUniqueIds } from "../lang/revit-target";
import { Scroll } from "../lang/scroll";
import { TooltipHint } from "../lang/tooltip";
import { valueRows, type ValueHandle } from "../lang/value";
import {
  COLLECTION_FEATURES,
  VIRTUAL_THRESHOLD,
  compareValues,
  matchesTableQuery,
  resolveStateProps,
  rowDamage,
  useCollectionVirtualizer,
  type Column,
  type ListReading,
  type TableSelection,
  type TableState,
} from "./engine";
import { Row } from "./row";
import { CellContextMenu, QueryWorkbench, type CellMenuTarget } from "./table-popovers";
import "./collection.css";

/* ── Cell navigation context ─────────────────────────────────────────────────────────── */

export type CellMove = "up" | "down" | "left" | "right";
export type MoveCell = (direction: CellMove) => boolean;

const CellNavigationContext = createContext<MoveCell | null>(null);

export function CellNavigationProvider({
  move,
  children,
}: {
  move: MoveCell;
  children: ReactNode;
}) {
  return <CellNavigationContext value={move}>{children}</CellNavigationContext>;
}

export function useCellNavigation(): MoveCell | null {
  return useContext(CellNavigationContext);
}

/* ── ReadCell & verdictInk ───────────────────────────────────────────────────────────── */

export function verdictInk(tone?: Tone): string {
  return tokenRef(tone ?? "ink-2");
}

export function ReadCell({
  value,
  reason,
  className,
  "data-tone": tone,
}: {
  value: ReactNode;
  reason?: string;
  className?: string;
  "data-tone"?: Tone;
}) {
  const cell = (
    <span
      data-tone={tone}
      className={cn(
        "block min-w-0 truncate px-(--item-pad-x) t-small face-mono text-ink-2",
        className,
      )}
    >
      {value}
    </span>
  );
  return reason ? <TooltipHint content={reason}>{cell}</TooltipHint> : cell;
}

/* ── Table Props ─────────────────────────────────────────────────────────────────────── */

export type TableProps<Row extends RowData, Data = readonly Row[]> = (
  | { rows: readonly Row[]; value?: never; rowsOf?: never }
  | { value: ValueHandle<Data>; rowsOf: (data: Data) => readonly Row[]; rows?: never }
) & {
  columns: readonly Column<Row>[];
  rowKey: (row: Row) => string;
  label: string;
  caption?: ReactNode;
  maxHeight?: string;
  empty?: ReactNode;
  activeKey?: string | null;
  visibleKeys?: readonly string[];
  onRowClick?: (row: Row) => void;
  subject?: (row: Row) => Ref;
  keep?: (row: Row) => boolean;
  state?: TableState;
  onStateChange?: (state: TableState) => void;
  status?: ListReading;
  failure?: string;
  selection?: TableSelection;
  activeColumn?: string | null;
  onActiveHidden?: (refusal: string) => void;
  onRowHover?: (row: Row | null) => void;
  rowClassName?: (row: Row) => string | undefined;
  revit?: (row: Row) => readonly number[];
  gutter?: (row: Row) => { count: number; title: string; tone?: Tone } | null;
  cellEdit?: {
    read: (row: Row, column: string) => string;
    fill: (cells: readonly { row: Row; column: string }[], text: string) => void;
  };
  workbench?: boolean;
  resizable?: boolean;
};

const EMPTY_TABLE_STATE: TableState = { sorts: [], query: "" };

function buildColumnDefs<Row extends RowData>(
  columns: readonly Column<Row>[],
  resizableTable: boolean,
): ColumnDef<typeof COLLECTION_FEATURES, Row, unknown>[] {
  const makeLeaf = (col: Column<Row>): ColumnDef<typeof COLLECTION_FEATURES, Row, unknown> => ({
    id: col.key,
    header: () => col.header ?? col.label,
    accessorFn: (row) => {
      if (col.sort) return col.sort(row);
      if ("state" in col && col.state) {
        const resolved = resolveStateProps(col.state(row));
        const lbl = col.word?.(row) ?? cellStateLabel(resolved);
        const rank = (CELL_STATE_ORDER as readonly string[]).indexOf(lbl);
        return rank >= 0 ? rank : lbl;
      }
      if ("verdict" in col && col.verdict) return col.verdict(row)?.word ?? "";
      return col.facet?.(row) ?? col.search?.(row) ?? "";
    },
    sortFn: (rowA, rowB) => compareValues(rowA.getValue(col.key), rowB.getValue(col.key)),
    enableSorting: Boolean(col.sort || ("state" in col && col.state)),
    enableHiding: !col.lock,
    enablePinning: Boolean(col.lock),
    enableGrouping: Boolean(col.facet),
    enableResizing: col.resizable ?? resizableTable,
    meta: { col },
  });

  // Group columns preserving declaration order when Column.group is set
  const root: ColumnDef<typeof COLLECTION_FEATURES, Row, unknown>[] = [];
  for (const col of columns) {
    const leaf = makeLeaf(col);
    const groups = col.group == null ? [] : Array.isArray(col.group) ? col.group : [col.group];
    if (!groups.length) {
      root.push(leaf);
      continue;
    }
    let level = root;
    for (let i = 0; i < groups.length; i++) {
      const gLabel = groups[i]!;
      const gId = `__grp_${groups.slice(0, i + 1).join("/")}`;
      const existing = level.at(-1);
      if (existing && "columns" in existing && existing.id === gId) {
        level = existing.columns as ColumnDef<typeof COLLECTION_FEATURES, Row, unknown>[];
      } else {
        const nextGroup: ColumnDef<typeof COLLECTION_FEATURES, Row, unknown> = {
          id: gId,
          header: () => gLabel,
          columns: [],
        };
        level.push(nextGroup);
        level = (nextGroup as { columns: ColumnDef<typeof COLLECTION_FEATURES, Row, unknown>[] })
          .columns;
      }
    }
    level.push(leaf);
  }
  return root;
}

/* ── Cell Host Wrapper (stable td ref for StateCell) ─────────────────────────────────── */

function GridCell<Row extends RowData>({
  cellId,
  row,
  col,
  isFocused,
  isSelected,
  isLocked,
  isLockEdge,
  lockLeft,
  widthPx,
  moveCell,
  onFocusCell,
  onContextMenuCell,
  onStartType,
}: {
  cellId: string;
  row: Row;
  col: Column<Row>;
  isFocused: boolean;
  isSelected: boolean;
  isLocked: boolean;
  isLockEdge: boolean;
  lockLeft: number;
  widthPx?: number;
  moveCell: MoveCell;
  onFocusCell: (e: MouseEvent<HTMLTableCellElement>) => void;
  onContextMenuCell: (el: HTMLTableCellElement, e: MouseEvent<HTMLTableCellElement>) => void;
  onStartType: (char: string) => void;
}) {
  const tdRef = useRef<HTMLTableCellElement | null>(null);

  let content: ReactNode;
  if ("state" in col && col.state) {
    const resolved = resolveStateProps(col.state(row));
    content = <StateCell scale="row" {...resolved} onNavigate={moveCell} />;
  } else if ("verdict" in col && col.verdict) {
    const verdict = col.verdict(row);
    if (verdict) {
      const node = (
        <span className="inline-flex min-w-0 items-center gap-1.5 px-(--item-pad-x) t-small">
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: verdictInk(verdict.tone) }}
          />
          <span
            data-tone={verdict.tone === "alarm" ? "alarm" : undefined}
            className={cn("truncate", verdict.tone !== "alarm" && "text-ink-2")}
          >
            {verdict.word}
          </span>
        </span>
      );
      content = verdict.note ? <TooltipHint content={verdict.note}>{node}</TooltipHint> : node;
    } else {
      content = null;
    }
  } else {
    // Critical React stability rule: invoke col.cell(row) directly so editors never remount.
    content = col.cell(row);
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTableCellElement>) => {
    if (event.target !== event.currentTarget) return;
    if (
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      event.key !== " "
    ) {
      onStartType(event.key);
    }
  };

  return (
    <td
      ref={tdRef}
      role="gridcell"
      tabIndex={isFocused ? 0 : -1}
      data-master-cell=""
      data-cell-id={cellId}
      data-column-key={col.key}
      data-column-label={col.label}
      data-lock={isLocked ? "" : undefined}
      data-lock-edge={isLockEdge ? "" : undefined}
      aria-selected={isSelected || undefined}
      style={{
        ...(isLocked ? { left: `${lockLeft}px` } : undefined),
        ...(widthPx ? { width: `${widthPx}px` } : undefined),
      }}
      className={cn(
        "h-(--item-h) min-w-0 overflow-hidden hairline-b-inset p-0",
        col.right && "text-right",
        col.width,
      )}
      onClick={onFocusCell}
      onKeyDown={handleKeyDown}
      onCompositionStart={() => onStartType("")}
      onContextMenu={(e) => {
        if (
          e.target instanceof Element &&
          e.target.closest('input, textarea, select, [contenteditable="true"]')
        ) {
          return;
        }
        e.preventDefault();
        if (tdRef.current) onContextMenuCell(tdRef.current, e);
      }}
    >
      <CellNavigationProvider move={moveCell}>
        <CellHost.Provider value={tdRef as RefObject<HTMLElement | null>}>
          <div className="min-w-0 truncate">{content}</div>
        </CellHost.Provider>
      </CellNavigationProvider>
    </td>
  );
}

/* ── Main Table Component ────────────────────────────────────────────────────────────── */

export function Table<Row extends RowData, Data = readonly Row[]>(props: TableProps<Row, Data>) {
  const {
    columns,
    rowKey,
    label,
    caption,
    maxHeight,
    empty,
    activeKey,
    visibleKeys,
    onRowClick,
    subject,
    keep,
    state: controlledState,
    onStateChange,
    status: statusProp,
    failure: failureProp,
    activeColumn,
    onActiveHidden,
    onRowHover,
    rowClassName,
    revit,
    gutter,
    cellEdit,
    workbench = false,
    resizable = false,
  } = props;

  const derived =
    props.value !== undefined && props.rowsOf !== undefined
      ? valueRows(props.value, props.rowsOf)
      : { items: props.rows ?? [], status: "ready" as ListReading, failure: undefined };

  const rawRows = derived.items;
  const reading = statusProp ?? derived.status;
  const failure = failureProp ?? derived.failure;

  const [internalState, setInternalState] = useState<TableState>(EMPTY_TABLE_STATE);
  const state = controlledState ?? internalState;
  const setTableState = useCallback(
    (next: TableState) => {
      if (controlledState === undefined) setInternalState(next);
      onStateChange?.(next);
    },
    [controlledState, onStateChange],
  );

  const [sortStatus, setSortStatus] = useState("");
  const [cellSelection, setCellSelection] = useState<CellSelectionState>([]);
  const [focusedCell, setFocusedCell] = useState<{ rowId: string; colKey: string } | null>(null);
  const [fillDraft, setFillDraft] = useState<string | null>(null);
  const [menuTarget, setMenuTarget] = useState<CellMenuTarget<Row> | null>(null);
  const [scrolledX, setScrolledX] = useState(false);

  const scrollElRef = useRef<HTMLDivElement | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const clickedKeyRef = useRef<string | null>(null);

  const visibleKeySet = useMemo(() => (visibleKeys ? new Set(visibleKeys) : null), [visibleKeys]);
  const scopedRows = useMemo(
    () => (visibleKeySet ? rawRows.filter((r) => visibleKeySet.has(rowKey(r))) : rawRows),
    [rawRows, visibleKeySet, rowKey],
  );

  const colMap = useMemo(() => new Map(columns.map((c) => [c.key, c])), [columns]);
  const hasStateCol = useMemo(() => columns.some((c) => "state" in c && c.state), [columns]);
  const columnDefs = useMemo(() => buildColumnDefs(columns, resizable), [columns, resizable]);

  const sortingState = useMemo<SortingState>(
    () => state.sorts.map((s) => ({ id: s.key, desc: s.dir === "desc" })),
    [state.sorts],
  );
  const visibilityState = useMemo<VisibilityState>(() => {
    const out: VisibilityState = {};
    for (const k of state.hiddenColumns ?? []) out[k] = false;
    return out;
  }, [state.hiddenColumns]);
  const pinningState = useMemo<ColumnPinningState>(() => {
    const start: string[] = [];
    for (const c of columns) {
      if (c.lock) start.push(c.key);
      else break;
    }
    return { start, end: [] };
  }, [columns]);
  const groupingState = useMemo<GroupingState>(() => state.grouping ?? [], [state.grouping]);
  const sizingState = useMemo<ColumnSizingState>(
    () => state.columnSizing ?? {},
    [state.columnSizing],
  );

  const table = useTable({
    features: COLLECTION_FEATURES,
    data: scopedRows as Row[],
    columns: columnDefs,
    getRowId: (row) => rowKey(row),
    columnResizeMode: "onChange",
    globalFilterFn: (row) => matchesTableQuery(row.original, state.query, columns),
    state: {
      sorting: sortingState,
      globalFilter: state.query.trim() || undefined,
      columnVisibility: visibilityState,
      columnPinning: pinningState,
      grouping: groupingState,
      columnSizing: sizingState,
      cellSelection,
    },
    onCellSelectionChange: setCellSelection,
    onColumnSizingChange: (updater) => {
      const next = typeof updater === "function" ? updater(sizingState) : updater;
      setTableState({ ...state, columnSizing: next });
    },
  });

  const shownRows = table.getRowModel().rows;
  const visibleLeafCols = table.getVisibleLeafColumns();
  const colCount = visibleLeafCols.length + (gutter ? 1 : 0);

  // Measure pinned column left offsets
  const lockLeftMap = useMemo(() => {
    const offsets = new Map<string, number>();
    let acc = gutter ? 28 : 0;
    for (const key of pinningState.start ?? []) {
      offsets.set(key, acc);
      acc += sizingState[key] ?? 140;
    }
    return offsets;
  }, [pinningState.start, sizingState, gutter]);
  const lastLockKey = pinningState.start?.at(-1);

  // Virtualizer with pinned indices for focused, activeKey, and keep() rows
  const virtualize = shownRows.length >= VIRTUAL_THRESHOLD;
  const pinnedIndices = useMemo(() => {
    if (!virtualize) return undefined;
    const out: number[] = [];
    for (let i = 0; i < shownRows.length; i++) {
      const r = shownRows[i]!;
      if (
        r.id === activeKey ||
        r.id === focusedCell?.rowId ||
        (!r.getIsGrouped() && keep?.(r.original))
      ) {
        out.push(i);
      }
    }
    return out;
  }, [virtualize, shownRows, activeKey, focusedCell?.rowId, keep]);

  const virtualizer = useCollectionVirtualizer({
    count: shownRows.length,
    scrollElement: scrollEl,
    enabled: virtualize,
    scrollPaddingStart: 28,
    pinnedIndices,
  });

  // Track horizontal scroll for pinned-column divider
  useEffect(() => {
    if (!scrollEl) return;
    const onScroll = () => setScrolledX(scrollEl.scrollLeft > 0);
    onScroll();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => scrollEl.removeEventListener("scroll", onScroll);
  }, [scrollEl]);

  // External activeKey / activeColumn arrival (N1: skip if triggered by clicking the row)
  useEffect(() => {
    if (!activeKey) return;
    if (clickedKeyRef.current === activeKey) {
      clickedKeyRef.current = null;
      return;
    }
    const rowIdx = shownRows.findIndex((r) => r.id === activeKey);
    if (rowIdx < 0) {
      onActiveHidden?.("Row is hidden by the current filter");
      return;
    }
    if (activeColumn && (state.hiddenColumns ?? []).includes(activeColumn)) {
      onActiveHidden?.(`Column ${activeColumn} is hidden`);
      return;
    }
    if (virtualize) virtualizer.scrollToIndex(rowIdx, { align: "auto" });
    requestAnimationFrame(() => {
      const host = tbodyRef.current;
      if (!host) return;
      const tr = host.querySelector<HTMLElement>(`tr[data-key="${CSS.escape(activeKey)}"]`);
      if (!tr) return;
      land(tr);
      if (activeColumn) {
        const td = tr.querySelector<HTMLElement>(
          `td[data-column-key="${CSS.escape(activeColumn)}"]`,
        );
        if (td) {
          setFocusedCell({ rowId: activeKey, colKey: activeColumn });
          focusQuiet(td);
        }
      }
    });
  }, [
    activeKey,
    activeColumn,
    shownRows,
    state.hiddenColumns,
    virtualize,
    virtualizer,
    onActiveHidden,
  ]);

  const handleSortClick = (col: Column<Row>, shift: boolean) => {
    const existing = state.sorts.find((s) => s.key === col.key);
    const nextDir: "asc" | "desc" = existing?.dir === "asc" ? "desc" : "asc";
    const nextSorts = shift
      ? existing
        ? state.sorts.map((s) => (s.key === col.key ? { ...s, dir: nextDir } : s))
        : [...state.sorts, { key: col.key, dir: "asc" as const }]
      : [{ key: col.key, dir: nextDir }];
    setTableState({ ...state, sorts: nextSorts });
    setSortStatus(
      `Sorted by ${col.label}, ${nextDir === "asc" ? "ascending" : "descending"}, ${shownRows.length} rows`,
    );
  };

  // Directional gridcell navigation
  const moveFrom = useCallback(
    (rowIdx: number, colIdx: number, dir: CellMove): boolean => {
      const maxR = shownRows.length - 1;
      const maxC = visibleLeafCols.length - 1;
      if (maxR < 0 || maxC < 0) return false;
      let nr = rowIdx;
      let nc = colIdx;
      if (dir === "up") nr = Math.max(0, rowIdx - 1);
      else if (dir === "down") nr = Math.min(maxR, rowIdx + 1);
      else if (dir === "left") {
        if (colIdx > 0) nc = colIdx - 1;
        else if (rowIdx > 0) {
          nr = rowIdx - 1;
          nc = maxC;
        }
      } else if (dir === "right") {
        if (colIdx < maxC) nc = colIdx + 1;
        else if (rowIdx < maxR) {
          nr = rowIdx + 1;
          nc = 0;
        }
      }
      if (nr === rowIdx && nc === colIdx) return false;
      const targetRow = shownRows[nr];
      const targetCol = visibleLeafCols[nc];
      if (!targetRow || !targetCol) return false;
      setFocusedCell({ rowId: targetRow.id, colKey: targetCol.id });
      setCellSelection([
        {
          anchorRowId: targetRow.id,
          anchorColumnId: targetCol.id,
          focusRowId: targetRow.id,
          focusColumnId: targetCol.id,
        },
      ]);
      if (virtualize) virtualizer.scrollToIndex(nr, { align: "auto" });
      requestAnimationFrame(() => {
        const td = tbodyRef.current?.querySelector<HTMLElement>(
          `tr[data-key="${CSS.escape(targetRow.id)}"] td[data-column-key="${CSS.escape(targetCol.id)}"]`,
        );
        if (td) {
          td.scrollIntoView?.({ block: "nearest", inline: "nearest" });
          focusQuiet(td);
        }
      });
      return true;
    },
    [shownRows, visibleLeafCols, virtualize, virtualizer],
  );

  const focusedPos = useCallback(() => {
    const active = document.activeElement;
    const td =
      active instanceof Element
        ? active.closest<HTMLTableCellElement>("td[data-master-cell]")
        : null;
    const tr = td?.closest<HTMLTableRowElement>("tr[data-key]");
    if (!td || !tr) return null;
    const rowId = tr.getAttribute("data-key")!;
    const colKey = td.getAttribute("data-column-key")!;
    const rIdx = shownRows.findIndex((r) => r.id === rowId);
    const cIdx = visibleLeafCols.findIndex((c) => c.id === colKey);
    return rIdx >= 0 && cIdx >= 0 ? { td, rowId, colKey, rIdx, cIdx } : null;
  }, [shownRows, visibleLeafCols]);

  const enterEditOnTd = (td: HTMLTableCellElement) => {
    const editor = td.querySelector<HTMLElement>(
      "input, textarea, select, [data-cell-editor], button",
    );
    if (editor) {
      editor.focus();
      return true;
    }
    return false;
  };

  const gridKey = (
    hotkey: Parameters<typeof useScopeKeys>[0][number]["hotkey"],
    keyLabel: string,
    run: (p: NonNullable<ReturnType<typeof focusedPos>>, e: globalThis.KeyboardEvent) => boolean,
  ) => ({
    hotkey,
    label: keyLabel,
    callback: (e: globalThis.KeyboardEvent) => {
      const p = focusedPos();
      if (p && run(p, e)) e.preventDefault();
    },
    options: { preventDefault: false },
  });

  useScopeKeys(
    [
      gridKey("ArrowUp", "Cell up", (p, e) => e.target === p.td && moveFrom(p.rIdx, p.cIdx, "up")),
      gridKey(
        "ArrowDown",
        "Cell down",
        (p, e) => e.target === p.td && moveFrom(p.rIdx, p.cIdx, "down"),
      ),
      gridKey(
        "ArrowLeft",
        "Cell left",
        (p, e) => e.target === p.td && moveFrom(p.rIdx, p.cIdx, "left"),
      ),
      gridKey(
        "ArrowRight",
        "Cell right",
        (p, e) => e.target === p.td && moveFrom(p.rIdx, p.cIdx, "right"),
      ),
      gridKey("Tab", "Next cell", (p, e) => e.target === p.td && moveFrom(p.rIdx, p.cIdx, "right")),
      gridKey(
        "Shift+Tab",
        "Previous cell",
        (p, e) => e.target === p.td && moveFrom(p.rIdx, p.cIdx, "left"),
      ),
      gridKey("Enter", "Edit or move down", (p, e) => {
        if (e.target !== p.td) return false;
        if (!enterEditOnTd(p.td)) moveFrom(p.rIdx, p.cIdx, "down");
        return true;
      }),
      gridKey(
        "Shift+Enter",
        "Cell up",
        (p, e) => e.target === p.td && moveFrom(p.rIdx, p.cIdx, "up"),
      ),
      gridKey("F2", "Edit cell", (p) => enterEditOnTd(p.td)),
      gridKey("Shift+F10", "Cell menu", (p) => {
        const row = shownRows[p.rIdx];
        const col = colMap.get(p.colKey);
        if (!row || !col || row.getIsGrouped()) return false;
        setMenuTarget({
          anchor: p.td,
          row: row.original,
          column: col,
          text: cellEdit?.read(row.original, col.key) ?? p.td.textContent ?? "",
          editable: Boolean(cellEdit || ("state" in col && col.state)),
          revitIds: revit?.(row.original) ?? rowRevit(row.original, row.id),
        });
        return true;
      }),
    ],
    tbodyRef,
  );

  const selectedCellsCount = useMemo(() => {
    const last = cellSelection.at(-1);
    if (!last) return 0;
    const rA = shownRows.findIndex((r) => r.id === last.anchorRowId);
    const rB = shownRows.findIndex((r) => r.id === last.focusRowId);
    const cA = visibleLeafCols.findIndex((c) => c.id === last.anchorColumnId);
    const cB = visibleLeafCols.findIndex((c) => c.id === last.focusColumnId);
    if (rA < 0 || rB < 0 || cA < 0 || cB < 0) return 0;
    return (Math.abs(rB - rA) + 1) * (Math.abs(cB - cA) + 1);
  }, [cellSelection, shownRows, visibleLeafCols]);

  const commitFillDraft = () => {
    if (fillDraft == null || !cellEdit) return;
    const last = cellSelection.at(-1);
    if (last) {
      const rA = shownRows.findIndex((r) => r.id === last.anchorRowId);
      const rB = shownRows.findIndex((r) => r.id === last.focusRowId);
      const cA = visibleLeafCols.findIndex((c) => c.id === last.anchorColumnId);
      const cB = visibleLeafCols.findIndex((c) => c.id === last.focusColumnId);
      const targets: { row: Row; column: string }[] = [];
      for (let r = Math.min(rA, rB); r <= Math.max(rA, rB); r++) {
        const row = shownRows[r];
        if (!row || row.getIsGrouped()) continue;
        for (let c = Math.min(cA, cB); c <= Math.max(cA, cB); c++) {
          const col = visibleLeafCols[c];
          if (col) targets.push({ row: row.original, column: col.id });
        }
      }
      if (targets.length) cellEdit.fill(targets, fillDraft);
    }
    setFillDraft(null);
  };

  const virtualItems = virtualize ? virtualizer.getVirtualItems() : null;
  const topSpacer = virtualItems?.length ? virtualItems[0]!.start : 0;
  const bottomSpacer = virtualItems?.length
    ? Math.max(0, virtualizer.getTotalSize() - virtualItems.at(-1)!.end)
    : 0;
  const renderedIndices = virtualItems
    ? virtualItems.map((v) => v.index)
    : shownRows.map((_, i) => i);

  const firstFocusKey =
    focusedCell ??
    (shownRows[0] && visibleLeafCols[0]
      ? { rowId: shownRows[0].id, colKey: visibleLeafCols[0].id }
      : null);

  return (
    <div className="flex min-h-0 min-w-0 flex-col">
      {workbench ? (
        <div className="flex items-center justify-end gap-1 hairline-b px-(--item-pad-x) py-1">
          <QueryWorkbench columns={columns} state={state} onStateChange={setTableState} />
        </div>
      ) : null}

      <Scroll
        ref={(node) => {
          scrollElRef.current = node;
          setScrollEl(node);
        }}
        axis="both"
        maxHeight={maxHeight}
        data-table-scroll=""
        data-scrolled-x={scrolledX ? "" : undefined}
        className="w-full"
      >
        <table
          data-table=""
          role="grid"
          aria-label={label}
          aria-rowcount={shownRows.length}
          aria-colcount={colCount}
        >
          {caption != null ? (
            <caption className="px-(--item-pad-x) py-1 text-left role-titlebar">{caption}</caption>
          ) : null}

          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {gutter && hg.depth === table.getHeaderGroups().length - 1 ? (
                  <th
                    scope="col"
                    data-master-gutter=""
                    data-surface="artifact"
                    className="h-(--item-h) w-7 hairline-b p-0"
                  />
                ) : null}
                {hg.headers.map((header) => {
                  const col = colMap.get(header.column.id);
                  const sortEntry = col ? state.sorts.find((s) => s.key === col.key) : undefined;
                  const sortRank = sortEntry ? state.sorts.indexOf(sortEntry) + 1 : 0;
                  const sortable = Boolean(col && (col.sort || ("state" in col && col.state)));
                  const isLocked = Boolean(col?.lock);
                  const isLockEdge = isLocked && col?.key === lastLockKey;
                  const widthPx = sizingState[header.column.id];

                  return (
                    <th
                      key={header.id}
                      scope="col"
                      colSpan={header.colSpan > 1 ? header.colSpan : undefined}
                      data-column-key={col?.key}
                      data-lock={isLocked ? "" : undefined}
                      data-lock-edge={isLockEdge ? "" : undefined}
                      data-surface="artifact"
                      aria-sort={
                        sortEntry
                          ? sortEntry.dir === "asc"
                            ? "ascending"
                            : "descending"
                          : undefined
                      }
                      style={{
                        ...(isLocked && col
                          ? { left: `${lockLeftMap.get(col.key) ?? 0}px` }
                          : undefined),
                        ...(widthPx ? { width: `${widthPx}px` } : undefined),
                      }}
                      className={cn(
                        "relative h-(--item-h) hairline-b p-0 text-left role-colhead select-none",
                        col?.right && "text-right",
                        col?.width,
                        col?.headerClassName,
                      )}
                    >
                      {header.isPlaceholder ? null : sortable && col ? (
                        <button
                          type="button"
                          data-colhead-trigger=""
                          aria-description="Sortable"
                          title={col.title}
                          onClick={(e) => handleSortClick(col, e.shiftKey)}
                          className={cn(
                            "flex h-full min-h-(--item-h) w-full cursor-pointer items-center gap-1 px-(--item-pad-x) role-colhead outline-none",
                            col.right && "justify-end",
                          )}
                        >
                          <span className="truncate">{col.header ?? col.label}</span>
                          {sortEntry ? (
                            <span
                              aria-hidden="true"
                              className="inline-flex shrink-0 items-center gap-0.5 text-ink"
                            >
                              {sortEntry.dir === "asc" ? (
                                <ArrowUp className="size-3" />
                              ) : (
                                <ArrowDown className="size-3" />
                              )}
                              {state.sorts.length > 1 ? (
                                <sup className="face-mono">{sortRank}</sup>
                              ) : null}
                            </span>
                          ) : null}
                        </button>
                      ) : (
                        <span
                          title={col?.title}
                          className={cn(
                            "flex h-full items-center px-(--item-pad-x) truncate",
                            col?.right && "justify-end",
                          )}
                        >
                          {col
                            ? (col.header ?? col.label)
                            : String(header.column.columnDef.header ?? "")}
                        </span>
                      )}

                      {header.column.getCanResize() ? (
                        <div
                          role="separator"
                          aria-orientation="vertical"
                          aria-label={`Resize ${col?.label ?? header.column.id}`}
                          onMouseDown={header.getResizeHandler()}
                          onTouchStart={header.getResizeHandler()}
                          className="absolute inset-y-0 right-0 w-1 cursor-col-resize hover:bg-line-2"
                        />
                      ) : null}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>

          <tbody ref={tbodyRef}>
            {topSpacer > 0 ? (
              <tr data-master-spacer="" aria-hidden="true">
                <td colSpan={colCount} style={{ height: `${topSpacer}px`, padding: 0 }} />
              </tr>
            ) : null}

            {renderedIndices.map((rowIndex) => {
              const row = shownRows[rowIndex]!;
              if (row.getIsGrouped()) {
                return (
                  <tr key={row.id} data-index={rowIndex} data-surface="artifact">
                    <td colSpan={colCount} className="h-(--item-h) hairline-b px-(--item-pad-x)">
                      <button
                        type="button"
                        onClick={row.getToggleExpandedHandler()}
                        className="flex items-center gap-1 t-small t-upper"
                      >
                        <ChevronRight
                          aria-hidden="true"
                          className={cn(
                            "size-3 transition-transform",
                            row.getIsExpanded() && "rotate-90",
                          )}
                        />
                        <span>
                          {typeof row.groupingValue === "string" ||
                          typeof row.groupingValue === "number"
                            ? String(row.groupingValue)
                            : ""}
                        </span>
                        <span className="face-mono text-ink-mute">{row.subRows.length}</span>
                      </button>
                    </td>
                  </tr>
                );
              }

              const orig = row.original;
              const dmg = rowDamage(orig, columns);
              const gutterInfo = gutter?.(orig);
              const revitIds = revit?.(orig) ?? rowRevit(orig, row.id);
              const uniqueIds = rowUniqueIds(orig);
              const isActive = activeKey != null && row.id === activeKey;

              return (
                <Row
                  key={row.id}
                  as="tr"
                  data-key={row.id}
                  data-index={rowIndex}
                  active={isActive}
                  damage={dmg}
                  subject={subject?.(orig)}
                  revit={revitIds}
                  uniqueIds={uniqueIds}
                  className={rowClassName?.(orig)}
                  onClick={() => {
                    clickedKeyRef.current = row.id;
                    onRowClick?.(orig);
                  }}
                  onMouseEnter={() => onRowHover?.(orig)}
                  onMouseLeave={() => onRowHover?.(null)}
                >
                  {gutter ? (
                    <td
                      data-master-gutter=""
                      className="h-(--item-h) w-7 hairline-b-inset px-1 text-center face-mono t-small"
                      data-tone={gutterInfo?.tone}
                    >
                      {gutterInfo ? (
                        <TooltipHint content={gutterInfo.title}>
                          <span>{gutterInfo.count}</span>
                        </TooltipHint>
                      ) : null}
                    </td>
                  ) : null}

                  {row.getVisibleCells().map((cell, colIndex) => {
                    const col = colMap.get(cell.column.id);
                    if (!col) return null;
                    const isFocused =
                      firstFocusKey?.rowId === row.id && firstFocusKey?.colKey === col.key;
                    const isSelected = cell.getIsSelected();
                    const isLocked = Boolean(col.lock);
                    const isLockEdge = isLocked && col.key === lastLockKey;

                    return (
                      <GridCell
                        key={cell.id}
                        cellId={cell.id}
                        row={orig}
                        col={col}
                        isFocused={isFocused}
                        isSelected={isSelected}
                        isLocked={isLocked}
                        isLockEdge={isLockEdge}
                        lockLeft={lockLeftMap.get(col.key) ?? 0}
                        widthPx={sizingState[col.key]}
                        moveCell={(dir) => moveFrom(rowIndex, colIndex, dir)}
                        onFocusCell={(e) => {
                          setFocusedCell({ rowId: row.id, colKey: col.key });
                          if (e.shiftKey && cellSelection.length) {
                            const prev = cellSelection.at(-1)!;
                            setCellSelection([
                              { ...prev, focusRowId: row.id, focusColumnId: col.key },
                            ]);
                          } else {
                            setCellSelection([
                              {
                                anchorRowId: row.id,
                                anchorColumnId: col.key,
                                focusRowId: row.id,
                                focusColumnId: col.key,
                              },
                            ]);
                          }
                        }}
                        onContextMenuCell={(el) =>
                          setMenuTarget({
                            anchor: el,
                            row: orig,
                            column: col,
                            text: cellEdit?.read(orig, col.key) ?? el.textContent ?? "",
                            editable: Boolean(cellEdit || ("state" in col && col.state)),
                            revitIds,
                          })
                        }
                        onStartType={(char) => {
                          if (selectedCellsCount > 1 && cellEdit) {
                            setFillDraft(char);
                          } else {
                            const td = tbodyRef.current?.querySelector<HTMLTableCellElement>(
                              `td[data-cell-id="${CSS.escape(cell.id)}"]`,
                            );
                            if (td) enterEditOnTd(td);
                          }
                        }}
                      />
                    );
                  })}
                </Row>
              );
            })}

            {bottomSpacer > 0 ? (
              <tr data-master-spacer="" aria-hidden="true">
                <td colSpan={colCount} style={{ height: `${bottomSpacer}px`, padding: 0 }} />
              </tr>
            ) : null}
          </tbody>
        </table>

        {reading === "failed" && shownRows.length === 0 ? (
          <div role="status" className="px-(--item-pad-x) py-2" data-tone="caution">
            <OutcomeLine kind="error" label={failure ?? "read failed"} />
          </div>
        ) : reading === "pending" && shownRows.length === 0 ? (
          <div role="status" className="px-(--item-pad-x) py-2">
            <OutcomeLine kind="busy" label="reading…" />
          </div>
        ) : shownRows.length === 0 && empty != null ? (
          <div className="px-(--item-pad-x) py-3">{empty}</div>
        ) : null}
      </Scroll>

      {/* Range fill overlay when >1 cells selected */}
      {fillDraft != null && cellEdit ? (
        <div
          data-surface="artifact"
          className="flex items-center gap-2 hairline-t px-(--item-pad-x) py-1 t-small"
        >
          <span className="text-ink-2">{`Fill ${selectedCellsCount} cells:`}</span>
          <input
            autoFocus
            type="text"
            value={fillDraft}
            onChange={(e) => setFillDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitFillDraft();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setFillDraft(null);
              }
            }}
            className="h-(--control-h) flex-1 rounded-control border border-line bg-line/20 px-(--control-pad-x) t-small text-ink"
          />
          <Button kind="commit" label="Apply fill" onClick={commitFillDraft}>
            Fill
          </Button>
          <Button kind="quiet" icon={X} label="Cancel fill" onClick={() => setFillDraft(null)} />
        </div>
      ) : null}

      {/* Focused StateCell readout bar (subscribed selectively via table.Subscribe) */}
      {hasStateCol ? (
        <table.Subscribe selector={(s) => s.cellSelection}>
          {(sel) => {
            const last = sel.at(-1);
            if (!last) return null;
            const col = colMap.get(last.focusColumnId);
            const row = shownRows.find((r) => r.id === last.focusRowId);
            if (!col || !row || row.getIsGrouped() || !("state" in col) || !col.state) return null;
            const resolved = resolveStateProps(col.state(row.original));
            const facts = cellFactsText(resolved);
            const tag = col.word?.(row.original) ?? cellStateLabel(resolved);
            return (
              <div
                data-surface="artifact"
                className="flex h-(--item-h) items-center gap-2 hairline-t px-(--item-pad-x) t-small text-ink-2"
              >
                <span className="shrink-0 face-mono text-ink">{col.label}</span>
                <span className="shrink-0 t-upper">{tag}</span>
                {facts ? <span className="min-w-0 truncate">{facts}</span> : null}
              </div>
            );
          }}
        </table.Subscribe>
      ) : null}

      {/* Visually-hidden sort/status announcement region */}
      <span role="status" className="sr-only">
        {sortStatus}
      </span>

      <CellContextMenu
        target={menuTarget}
        onClose={() => setMenuTarget(null)}
        onCopy={(text) => {
          void navigator.clipboard?.writeText(text);
        }}
        onEdit={
          menuTarget?.editable
            ? () => {
                if (menuTarget) enterEditOnTd(menuTarget.anchor);
              }
            : undefined
        }
        onFilterClause={
          onStateChange || workbench
            ? (clause) =>
                setTableState({
                  ...state,
                  query: state.query.trim() ? `${state.query.trim()} ${clause}` : clause,
                })
            : undefined
        }
        onSort={(key, dir) => setTableState({ ...state, sorts: [{ key, dir }] })}
      />
    </div>
  );
}

/* ── TableFrame (Optional Header Strip + QueryWorkbench + Table) ─────────────────────── */

export function TableFrame<Row extends RowData, Data = readonly Row[]>({
  title,
  count,
  ...tableProps
}: TableProps<Row, Data> & {
  title?: ReactNode;
  count?: number;
}) {
  const [internal, setInternal] = useState<TableState>(EMPTY_TABLE_STATE);
  const state = tableProps.state ?? internal;
  const setState = tableProps.onStateChange ?? setInternal;
  const [draft, setDraft] = useState(state.query);
  const [, startTransition] = useTransition();

  useLayoutEffect(() => {
    setDraft(state.query);
  }, [state.query]);

  return (
    <div data-surface="artifact" className="flex min-h-0 min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 hairline-b px-(--item-pad-x) py-1">
        {title != null ? <span className="role-titlebar">{title}</span> : null}
        {count !== undefined ? (
          <span className="t-small face-mono text-ink-mute">{count}</span>
        ) : null}
        <div
          data-control-frame=""
          className="ml-auto flex h-(--control-h) min-w-36 max-w-64 flex-1 items-center gap-1 rounded-control border border-line bg-line/20 px-(--control-pad-x)"
        >
          <Search aria-hidden="true" className="size-3 shrink-0 text-ink-mute" />
          <input
            type="search"
            value={draft}
            aria-label={`Search ${tableProps.label}`}
            placeholder={`Filter ${tableProps.label.toLowerCase()}…`}
            onChange={(e) => {
              const q = e.target.value;
              setDraft(q);
              startTransition(() => setState({ ...state, query: q }));
            }}
            className="min-w-0 flex-1 bg-transparent t-small text-ink placeholder:text-ink-2 outline-none"
          />
          {draft ? (
            <Button
              icon={X}
              label="Clear filter"
              onClick={() => {
                setDraft("");
                setState({ ...state, query: "" });
              }}
            />
          ) : null}
        </div>
        <QueryWorkbench columns={tableProps.columns} state={state} onStateChange={setState} />
      </div>
      <Table {...tableProps} state={state} onStateChange={setState} workbench={false} />
    </div>
  );
}
