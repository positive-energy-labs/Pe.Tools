/**
 * Clean-room virtualized 2D Excel grid on `@tanstack/react-virtual` + pure `grid-core` reducer.
 * Host-first state split: the grid owns only cursor, range selection, inline draft, and TSV
 * clipboard; commits, async Host refusals, drift, provenance, and undo/redo live in caller props.
 *
 * It owns no keys, scroller, alarm paint or field frame of its own: structural keys go through
 * list's key door (`useListKeys`), the viewport is list's `Scroll` (the body virtualizes against
 * it through `useOwner`), drift and refusal wear ground's `data-damage`, Pea's stage ground's pea
 * tone, and the inline editor is write's framed `Field`. Columns virtualize like rows: a pinned
 * column (a row head) stays mounted and stuck at the inline start, and bands name column spans.
 */
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
  type VirtualItem,
} from "@tanstack/react-virtual";
import { useListKeys, type Bindings } from "../list/keys.ts";
import { Scroll, useOwner } from "../list/scroll.tsx";
import { Popover } from "../overlay/popover.tsx";
import { Field } from "../write/field.tsx";
import {
  afterCommit,
  boundsOf,
  clampCell,
  edgesOf,
  fromTsv,
  inBounds,
  initialGridState,
  isPrintableKey,
  reduceGrid,
  sameCell,
  toTsv,
  type GridAction,
  type GridCellCoord,
  type GridDraft,
  type GridSize,
  type GridState,
} from "./grid-core.ts";

export type GridColumnKind = "text" | "number";
export type GridStagedBy = "human" | "pea" | "page" | "device";

export interface GridColumn<TRow> {
  readonly key: string;
  readonly label: string;
  readonly width: number;
  readonly unit?: string;
  readonly kind?: GridColumnKind;
  readonly editable?: boolean;
  readonly format?: (value: string, row: TRow) => string;
  /** A row head: stays mounted and stuck at the inline start while the other columns scroll under it. */
  readonly pinned?: boolean;
  /** Head content in place of the label text; the label stays the accessible name. */
  readonly head?: ReactNode;
}

/** A name over adjacent columns `from`..`to` (a family over its types), drawn above the heads. */
export interface GridBand {
  readonly key: string;
  readonly from: number;
  readonly to: number;
  readonly node: ReactNode;
}

export interface GridCellDrift {
  /** What the cell's home holds now, beneath the value drawn. */
  readonly value: string;
  /** Who holds it (a model store's "Store"); defaults to Revit. */
  readonly holder?: string;
  /** Optional custom short badge text; defaults to `${holder}: ${value}`. */
  readonly label?: string;
}

export interface GridCellData {
  readonly value: string;
  readonly stagedBy?: GridStagedBy;
  readonly pending?: boolean;
  readonly drift?: GridCellDrift | null;
  readonly editable?: boolean;
  /** Why the cell reads as it does (a lock's reason, who staged it): overlay's hint. */
  readonly hint?: string;
  /** A control after the value (a row head's popover). */
  readonly trail?: ReactNode;
  /** A choice cell: its editor is this picker in a popover, and `choose` commits the text. */
  readonly pick?: (choose: (text: string) => void) => ReactNode;
}

export interface GridCellEdit {
  readonly rowId: string;
  readonly columnKey: string;
  readonly coord: GridCellCoord;
  readonly value: string;
}

/**
 * The Host's latest refusal: the one refusal input. It marks its cell refused and reopens that
 * cell's draft with the refused text once per `id` (deferred while another cell is editing).
 */
export interface GridRefusal {
  /** Monotonic or unique identifier so each async refusal reopens the draft once. */
  readonly id: string | number;
  readonly rowId: string;
  readonly columnKey: string;
  readonly text: string;
  readonly reason: string;
}

/**
 * One refusal for a whole commit (a paste, a fill): the first refused cell reopens with its own
 * reason, and that reason counts and says why the other cells were refused. Null when none were.
 */
export const gridRefusalOf = (refused: readonly Omit<GridRefusal, "id">[]): GridRefusal | null => {
  const [first, ...rest] = refused;
  if (!first) return null;
  const others = [...new Set(rest.map((r) => r.reason))].filter((r) => r !== first.reason);
  return {
    ...first,
    id: crypto.randomUUID(),
    reason: !rest.length
      ? first.reason
      : `${first.reason} · ${rest.length} more ${rest.length === 1 ? "cell" : "cells"} refused${others.length ? `: ${others.join("; ")}` : " the same way"}`,
  };
};

export interface GridActiveCell<TRow> {
  readonly row: TRow;
  readonly rowId: string;
  readonly column: GridColumn<TRow>;
  readonly coord: GridCellCoord;
  readonly cell: GridCellData;
}

export interface GridProps<TRow> {
  readonly columns: readonly GridColumn<TRow>[];
  readonly rows: readonly TRow[];
  readonly getRowId: (row: TRow) => string;
  readonly getCell: (row: TRow, column: GridColumn<TRow>, coord: GridCellCoord) => GridCellData;
  readonly isRowLocked?: (row: TRow) => boolean;
  /** The one commit path: an inline edit sends one edit; paste and Delete send the whole block. */
  readonly onCommit?: (edits: readonly GridCellEdit[]) => void | Promise<void>;
  readonly refusal?: GridRefusal | null;
  readonly bands?: readonly GridBand[];
  /** The cell a link located: it takes the cursor and focus once, and keeps its mark (N4). */
  readonly landed?: { readonly rowId: string; readonly columnKey: string } | null;
  /** What a row stands for, as data attributes over the default `data-subject` (its row id). */
  readonly rowAttrs?: (row: TRow) => Readonly<Record<`data-${string}`, string | undefined>>;
  /** Shown under the heads when there are no rows. */
  readonly empty?: ReactNode;
  readonly onActiveCellChange?: (active: GridActiveCell<TRow> | null) => void;
  readonly onActiveRowChange?: (rowId: string | null) => void;
  readonly ariaLabel?: string;
  readonly rowHeight?: number;
  readonly headerHeight?: number;
  readonly overscan?: number;
  readonly pageSize?: number;
  readonly height?: number | string;
  readonly className?: string;
}

/** Matches ground's `--spacing-row`. */
const DEFAULT_ROW_HEIGHT = 24;
const DEFAULT_HEADER_HEIGHT = 28;
const DEFAULT_OVERSCAN = 6;
const DEFAULT_PAGE_SIZE = 16;
/** Keys that move the cursor, and with Shift grow the range (grid-core's `movedCell`). */
const NAV_KEYS = [
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
] as const;

function parseCellAttr(value: string | undefined): GridCellCoord | null {
  if (!value) return null;
  const parts = value.split(":");
  if (parts.length !== 2) return null;
  const row = Number(parts[0]);
  const col = Number(parts[1]);
  if (!Number.isInteger(row) || !Number.isInteger(col)) return null;
  return { row, col };
}

function isImeComposing(e: ReactKeyboardEvent): boolean {
  return Boolean(
    e.nativeEvent.isComposing ||
    (e as unknown as { readonly isComposing?: boolean }).isComposing ||
    e.key === "Process" ||
    e.keyCode === 229,
  );
}

interface GridCellIdentity {
  readonly rowId: string;
  readonly columnKey: string;
}

interface TrackedGridState {
  readonly grid: GridState;
  readonly activeId: GridCellIdentity | null;
  readonly anchorId: GridCellIdentity | null;
  readonly extentId: GridCellIdentity | null;
}

const initialTrackedGridState: TrackedGridState = {
  grid: initialGridState,
  activeId: null,
  anchorId: null,
  extentId: null,
};

function sameOptionalCell(a: GridCellCoord | null, b: GridCellCoord | null): boolean {
  return a === b || sameCell(a, b);
}

function sameIdentity(a: GridCellIdentity | null, b: GridCellIdentity | null): boolean {
  return (
    a === b || (a !== null && b !== null && a.rowId === b.rowId && a.columnKey === b.columnKey)
  );
}

type TrackedGridAction =
  | {
      readonly kind: "grid";
      readonly action: GridAction;
      readonly resolveIdentity: (coord: GridCellCoord | null) => GridCellIdentity | null;
    }
  | {
      readonly kind: "reconcile";
      readonly grid: GridState;
      readonly activeId: GridCellIdentity | null;
      readonly anchorId: GridCellIdentity | null;
      readonly extentId: GridCellIdentity | null;
    };

function reduceTrackedGrid(state: TrackedGridState, action: TrackedGridAction): TrackedGridState {
  if (action.kind === "reconcile") {
    if (
      sameOptionalCell(state.grid.active, action.grid.active) &&
      sameOptionalCell(state.grid.anchor, action.grid.anchor) &&
      sameOptionalCell(state.grid.extent, action.grid.extent) &&
      state.grid.draft === action.grid.draft &&
      sameIdentity(state.activeId, action.activeId) &&
      sameIdentity(state.anchorId, action.anchorId) &&
      sameIdentity(state.extentId, action.extentId)
    ) {
      return state;
    }
    return {
      grid: action.grid,
      activeId: action.activeId,
      anchorId: action.anchorId,
      extentId: action.extentId,
    };
  }

  const nextGrid = reduceGrid(state.grid, action.action);
  if (nextGrid === state.grid) return state;
  return {
    grid: nextGrid,
    activeId: action.resolveIdentity(nextGrid.active),
    anchorId: action.resolveIdentity(nextGrid.anchor),
    extentId: action.resolveIdentity(nextGrid.extent),
  };
}

interface GridBodyProps {
  readonly count: number;
  readonly rowHeight: number;
  /** The whole sticky head: the bands' row and the heads' row. */
  readonly headHeight: number;
  readonly widths: readonly number[];
  readonly pinnedWidth: number;
  readonly overscan: number;
  readonly initialRect: { readonly width: number; readonly height: number };
  readonly getItemKey: (index: number) => string;
  /** Rows and columns kept mounted whatever the offset (active, editing, pinned), so focus never drops. */
  readonly keepRows: readonly (number | null)[];
  readonly keepCols: readonly (number | null)[];
  /** Scrolls the least that shows a cell clear of the sticky head and the pinned columns. */
  readonly reveal: RefObject<((cell: GridCellCoord) => void) | null>;
  readonly children: (
    items: readonly VirtualItem[],
    totalSize: number,
    cols: readonly number[],
  ) => ReactNode;
}

/** The default range plus the indexes in `keep`, which stay mounted whatever the offset. */
function useKeeping(keep: readonly (number | null)[], count: number) {
  const key = keep.filter((i) => i !== null).join(); // `keep` by value
  return useCallback(
    (range: Range) => {
      const base = defaultRangeExtractor(range);
      const extra = (key ? key.split(",").map(Number) : []).filter(
        (i) => i < count && !base.includes(i),
      );
      return extra.length > 0 ? [...new Set([...base, ...extra])].sort((a, b) => a - b) : base;
    },
    [key, count],
  );
}

/** The virtual body, both ways: it reads its scroller from the enclosing `Scroll` owner, never a ref. */
function GridBody(p: GridBodyProps) {
  const el = useOwner()?.el ?? null;
  const { widths } = p;
  const down = useVirtualizer({
    count: p.count,
    getScrollElement: () => el,
    estimateSize: () => p.rowHeight,
    overscan: p.overscan,
    scrollMargin: p.headHeight,
    scrollPaddingStart: p.headHeight,
    initialRect: p.initialRect,
    getItemKey: p.getItemKey,
    rangeExtractor: useKeeping(p.keepRows, p.count),
  });
  const across = useVirtualizer({
    horizontal: true,
    count: widths.length,
    getScrollElement: () => el,
    estimateSize: (i) => widths[i]!,
    overscan: p.overscan,
    scrollPaddingStart: p.pinnedWidth,
    initialRect: p.initialRect,
    rangeExtractor: useKeeping(p.keepCols, widths.length),
  });
  useLayoutEffect(() => across.measure(), [across, widths]);
  useImperativeHandle(
    p.reveal,
    () => (cell) => {
      down.scrollToIndex(cell.row);
      across.scrollToIndex(cell.col);
    },
    [down, across],
  );
  return p.children(
    down.getVirtualItems(),
    down.getTotalSize(),
    across.getVirtualItems().map((item) => item.index),
  );
}

export function Grid<TRow>({
  columns,
  rows,
  getRowId,
  getCell,
  isRowLocked,
  onCommit,
  refusal = null,
  bands,
  landed = null,
  rowAttrs,
  empty,
  onActiveCellChange,
  onActiveRowChange,
  ariaLabel = "Data grid",
  rowHeight = DEFAULT_ROW_HEIGHT,
  headerHeight = DEFAULT_HEADER_HEIGHT,
  overscan = DEFAULT_OVERSCAN,
  pageSize = DEFAULT_PAGE_SIZE,
  height,
  className,
}: GridProps<TRow>) {
  const [tracked, rawDispatch] = useReducer(reduceTrackedGrid, initialTrackedGridState);
  const [notice, setNotice] = useState<string | null>(null);
  const reveal = useRef<((cell: GridCellCoord) => void) | null>(null);
  const pickId = useId();
  const claimFocus = useRef(false);
  const located = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const lastRefusalId = useRef<string | number | null>(null);
  const hadDraft = useRef(false);
  const draftSettledRef = useRef(false);

  const getCellRef = useRef(getCell);
  getCellRef.current = getCell;
  const getRowIdRef = useRef(getRowId);
  getRowIdRef.current = getRowId;
  const onActiveCellChangeRef = useRef(onActiveCellChange);
  onActiveCellChangeRef.current = onActiveCellChange;
  const onActiveRowChangeRef = useRef(onActiveRowChange);
  onActiveRowChangeRef.current = onActiveRowChange;

  const size: GridSize = useMemo(
    () => ({ rows: rows.length, cols: columns.length, pageSize }),
    [rows.length, columns.length, pageSize],
  );
  const template = useMemo(() => columns.map((c) => `${c.width}px`).join(" "), [columns]);
  const totalWidth = useMemo(() => columns.reduce((sum, c) => sum + c.width, 0), [columns]);
  const widths = useMemo(() => columns.map((c) => c.width), [columns]);
  /** Each pinned column's stuck offset: the widths of the pinned columns before it. */
  const pins = useMemo(() => {
    let left = 0;
    return columns.map((c) => (c.pinned ? (left += c.width) - c.width : null));
  }, [columns]);
  const pinnedWidth = columns.reduce((sum, c) => sum + (c.pinned ? c.width : 0), 0);
  const headRow = bands ? 2 : 1;
  const headHeight = headerHeight * headRow;

  const rowIndexById = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < rows.length; i++) {
      map.set(getRowId(rows[i]!), i);
    }
    return map;
  }, [rows, getRowId]);

  const colIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < columns.length; i++) {
      map.set(columns[i]!.key, i);
    }
    return map;
  }, [columns]);

  const identityOf = useCallback(
    (coord: GridCellCoord | null): GridCellIdentity | null => {
      if (!coord) return null;
      const row = rows[coord.row];
      const col = columns[coord.col];
      if (!row || !col) return null;
      return { rowId: getRowIdRef.current(row), columnKey: col.key };
    },
    [rows, columns],
  );

  const dispatch = useCallback(
    (action: GridAction) => {
      rawDispatch({ kind: "grid", action, resolveIdentity: identityOf });
    },
    [identityOf],
  );

  const resolveCoord = (
    id: GridCellIdentity | null,
    fallback: GridCellCoord | null,
  ): GridCellCoord | null => {
    if (size.rows <= 0 || size.cols <= 0) return null;
    if (id) {
      const r = rowIndexById.get(id.rowId);
      const c = colIndexByKey.get(id.columnKey);
      if (r !== undefined && c !== undefined) {
        return fallback && fallback.row === r && fallback.col === c ? fallback : { row: r, col: c };
      }
    }
    if (!fallback) return null;
    const clamped = clampCell(fallback, size);
    return sameCell(clamped, fallback) ? fallback : clamped;
  };

  let resolvedDraft: GridDraft | null = null;
  let draftRowMissing = false;
  if (tracked.grid.draft) {
    const d = tracked.grid.draft;
    const r = rowIndexById.get(d.rowId);
    const c = colIndexByKey.get(d.columnKey);
    if (r !== undefined && c !== undefined) {
      resolvedDraft = d.cell.row === r && d.cell.col === c ? d : { ...d, cell: { row: r, col: c } };
    } else {
      draftRowMissing = true;
    }
  }

  const resolvedActive = resolveCoord(tracked.activeId, tracked.grid.active);
  const resolvedAnchor = resolveCoord(tracked.anchorId, tracked.grid.anchor);
  const resolvedExtent = resolveCoord(tracked.extentId, tracked.grid.extent);

  const state: GridState = {
    active: resolvedActive,
    anchor: resolvedAnchor,
    extent: resolvedExtent,
    draft: resolvedDraft,
  };

  const bounds = boundsOf(state);
  const activeRow = state.active?.row ?? null;
  const draftRow = state.draft?.cell.row ?? null;
  const getItemKey = useCallback((index: number) => getRowIdRef.current(rows[index]!), [rows]);
  const initialRect = useMemo(
    // Capped, so a wide matrix never mounts every column before the scroller is measured.
    () => ({ width: Math.min(Math.max(totalWidth, 320), 1920), height: rowHeight * pageSize }),
    [totalWidth, rowHeight, pageSize],
  );

  const canEditCell = useCallback(
    (coord: GridCellCoord): boolean => {
      const row = rows[coord.row];
      const col = columns[coord.col];
      if (!row || !col) return false;
      if (isRowLocked?.(row)) return false;
      const cell = getCellRef.current(row, col, coord);
      if (cell.editable !== undefined) return cell.editable;
      return col.editable !== false;
    },
    [rows, columns, isRowLocked],
  );

  const commitEdits = useCallback(
    (edits: readonly GridCellEdit[]) => {
      if (edits.length > 0) void onCommit?.(edits);
    },
    [onCommit],
  );

  const commitDraft = useCallback(
    // `draft` is the render-resolved draft: its `cell` was already rebased onto its identity.
    (draft: GridDraft, rawText: string) => {
      const coord = draft.cell;
      const row = rows[coord.row];
      const col = columns[coord.col];
      if (!row || !col || !canEditCell(coord)) return;
      const baseline = draft.originalValue ?? getCellRef.current(row, col, coord).value;
      if (rawText === baseline) return;
      setNotice(null);
      commitEdits([{ rowId: draft.rowId, columnKey: draft.columnKey, coord, value: rawText }]);
    },
    [rows, columns, canEditCell, commitEdits],
  );

  const commitBlock = useCallback(
    (start: GridCellCoord, matrix: readonly (readonly string[])[]) => {
      const edits: GridCellEdit[] = [];
      for (let dr = 0; dr < matrix.length; dr++) {
        const line = matrix[dr]!;
        for (let dc = 0; dc < line.length; dc++) {
          const coord: GridCellCoord = { row: start.row + dr, col: start.col + dc };
          const row = rows[coord.row];
          const col = columns[coord.col];
          if (!row || !col || !canEditCell(coord)) continue;
          edits.push({
            rowId: getRowIdRef.current(row),
            columnKey: col.key,
            coord,
            value: line[dc]!,
          });
        }
      }
      commitEdits(edits);
    },
    [rows, columns, canEditCell, commitEdits],
  );

  // Reconcile coordinates with row/column identity on reorder or shrink, and drop drafts whose row disappeared.
  useEffect(() => {
    if (draftRowMissing) {
      draftSettledRef.current = true;
      setNotice("Row was removed while editing; draft discarded.");
    }
    const nextActiveId = identityOf(resolvedActive);
    const nextAnchorId = identityOf(resolvedAnchor);
    const nextExtentId = identityOf(resolvedExtent);
    if (
      !sameOptionalCell(tracked.grid.active, resolvedActive) ||
      !sameOptionalCell(tracked.grid.anchor, resolvedAnchor) ||
      !sameOptionalCell(tracked.grid.extent, resolvedExtent) ||
      tracked.grid.draft !== resolvedDraft ||
      !sameIdentity(tracked.activeId, nextActiveId) ||
      !sameIdentity(tracked.anchorId, nextAnchorId) ||
      !sameIdentity(tracked.extentId, nextExtentId)
    ) {
      rawDispatch({
        kind: "reconcile",
        grid: {
          active: resolvedActive,
          anchor: resolvedAnchor,
          extent: resolvedExtent,
          draft: resolvedDraft,
        },
        activeId: nextActiveId,
        anchorId: nextAnchorId,
        extentId: nextExtentId,
      });
    }
  }, [
    draftRowMissing,
    resolvedActive,
    resolvedAnchor,
    resolvedExtent,
    resolvedDraft,
    tracked,
    identityOf,
  ]);

  // A located cell takes the cursor once per locate; the focus move below then claims DOM focus.
  const landedRow = landed ? rowIndexById.get(landed.rowId) : undefined;
  const landedCol = landed ? colIndexByKey.get(landed.columnKey) : undefined;
  const landedKey =
    landed && landedRow !== undefined && landedCol !== undefined
      ? `${landed.rowId}\n${landed.columnKey}`
      : null;
  useLayoutEffect(() => {
    const was = located.current;
    located.current = landedKey;
    if (landedKey === null || landedKey === was) return;
    claimFocus.current = true;
    dispatch({ type: "focus", cell: { row: landedRow!, col: landedCol! } });
  });

  // Move DOM focus to the active cell after navigation or when closing an inline editor.
  useLayoutEffect(() => {
    const closing = hadDraft.current && state.draft === null;
    hadDraft.current = state.draft !== null;
    if (!state.active || state.draft) return;
    const within =
      closing || claimFocus.current || rootRef.current?.contains(document.activeElement);
    claimFocus.current = false;
    if (rows.length > 0) reveal.current?.(state.active);
    const el = rootRef.current?.querySelector<HTMLElement>(
      `[data-grid-cell="${state.active.row}:${state.active.col}"]`,
    );
    if (within && el && document.activeElement !== el) {
      el.focus({ preventScroll: true });
    }
  }, [state.active, state.draft, rows.length, landedKey]);

  // Compute active cell snapshot without making effects depend on inline getCell/callback identities.
  const activeRowObj = state.active ? rows[state.active.row] : undefined;
  const activeColObj = state.active ? columns[state.active.col] : undefined;
  const activeSnapshot: GridActiveCell<TRow> | null =
    state.active && activeRowObj && activeColObj
      ? {
          row: activeRowObj,
          rowId: getRowId(activeRowObj),
          column: activeColObj,
          coord: state.active,
          cell: getCell(activeRowObj, activeColObj, state.active),
        }
      : null;

  const activeSnapshotRef = useRef(activeSnapshot);
  activeSnapshotRef.current = activeSnapshot;

  const activeRowId = activeSnapshot?.rowId ?? null;
  const activeColKey = activeSnapshot?.column.key ?? null;
  const activeCoordRow = activeSnapshot?.coord.row ?? null;
  const activeCoordCol = activeSnapshot?.coord.col ?? null;
  const activeCellValue = activeSnapshot?.cell.value;
  const activeCellStagedBy = activeSnapshot?.cell.stagedBy;
  const activeCellPending = activeSnapshot?.cell.pending;
  const activeCellDriftValue = activeSnapshot?.cell.drift?.value;
  const activeCellDriftLabel = activeSnapshot?.cell.drift?.label;
  const activeCellEditable = activeSnapshot?.cell.editable;

  useEffect(() => {
    onActiveRowChangeRef.current?.(activeRowId);
  }, [activeRowId]);

  useEffect(() => {
    onActiveCellChangeRef.current?.(activeSnapshotRef.current);
  }, [
    activeRowId,
    activeColKey,
    activeCoordRow,
    activeCoordCol,
    activeRowObj,
    activeColObj,
    activeCellValue,
    activeCellStagedBy,
    activeCellPending,
    activeCellDriftValue,
    activeCellDriftLabel,
    activeCellEditable,
  ]);

  // Reopen the inline draft with the Host's refusal reason when a new async refusal arrives,
  // deferring if another draft is currently active so in-progress edits are never clobbered.
  useEffect(() => {
    if (!refusal || refusal.id === lastRefusalId.current) return;
    if (state.draft !== null) return;
    const rowIndex = rowIndexById.get(refusal.rowId);
    const colIndex = colIndexByKey.get(refusal.columnKey);
    if (rowIndex === undefined || colIndex === undefined) return;
    const row = rows[rowIndex];
    const col = columns[colIndex];
    if (!row || !col) return;
    lastRefusalId.current = refusal.id;
    draftSettledRef.current = false;
    const coord: GridCellCoord = { row: rowIndex, col: colIndex };
    dispatch({ type: "focus", cell: coord });
    dispatch({
      type: "edit",
      text: refusal.text,
      refused: refusal.reason,
      rowId: refusal.rowId,
      columnKey: refusal.columnKey,
      originalValue: getCellRef.current(row, col, coord).value,
    });
  }, [refusal, state.draft, rowIndexById, colIndexByKey, rows, columns, dispatch]);

  /** Open the inline draft on the active cell, seeded with `text` (the cell's value by default). */
  const beginEdit = (cell: GridCellCoord, text?: string): boolean => {
    if (!canEditCell(cell)) return false;
    const row = rows[cell.row]!;
    const col = columns[cell.col]!;
    const currentValue = getCell(row, col, cell).value;
    draftSettledRef.current = false;
    dispatch({
      type: "edit",
      text: text ?? currentValue,
      rowId: getRowId(row),
      columnKey: col.key,
      originalValue: currentValue,
    });
    return true;
  };

  /**
   * Structural keys go through list's key door, scoped to this grid's root, so they never reach a
   * sibling grid. A binding returns `false` to let its key through: while a draft is open the
   * editor owns Enter, Tab and Escape, and a move that changes nothing (Tab at the last column,
   * Escape with no range) leaves the key to the page. Mod+C and Mod+V are not bound: the browser's
   * own copy and paste events carry the clipboard (`onCopy`, `onPaste`).
   */
  const at =
    (run: (active: GridCellCoord, e: KeyboardEvent) => unknown) =>
    (e: KeyboardEvent): unknown =>
      state.draft || !state.active ? false : run(state.active, e);
  const move = (key: string, shift = false, ctrl = false) =>
    at(() => {
      const action = { type: "key" as const, key, shift, ctrl, size };
      const next = reduceGrid(state, action);
      if (next === state) return false;
      const far = shift && key !== "Tab" ? next.extent : next.active;
      if (far) reveal.current?.(far);
      dispatch(action);
    });
  const enter = (shift: boolean) =>
    at(
      (active) =>
        beginEdit(active) ||
        dispatch({ type: "focus", cell: afterCommit(active, "Enter", shift, size) }),
    );
  const clear = at(() => {
    if (!bounds) return false;
    const emptyMatrix = Array.from({ length: bounds.bottom - bounds.top + 1 }, () =>
      Array<string>(bounds.right - bounds.left + 1).fill(""),
    );
    commitBlock({ row: bounds.top, col: bounds.left }, emptyMatrix);
  });
  const keys: Bindings = {
    Enter: enter(false),
    "Shift+Enter": enter(true),
    F2: at((active) => void beginEdit(active)),
    Delete: clear,
    Backspace: clear,
    Tab: move("Tab"),
    "Shift+Tab": move("Tab", true),
    Escape: move("Escape"),
    "Shift+Space": move(" ", true),
    "Mod+Space": move(" ", false, true),
    "Mod+A": move("a", false, true),
    "Mod+Home": move("Home", false, true),
    "Mod+End": move("End", false, true),
    "Mod+Shift+Home": move("Home", true, true),
    "Mod+Shift+End": move("End", true, true),
  };
  for (const key of NAV_KEYS) {
    keys[key] = move(key);
    keys[`Shift+${key}`] = move(key, true);
  }
  useListKeys(rootRef, keys);

  /** The one raw key listener: a printable character opens the draft seeded with it (IME-guarded). */
  const onCellKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(e) || state.draft || !state.active) return;
    if (!isPrintableKey(e) || e.key === " ") return;
    if (beginEdit(state.active, e.key)) e.preventDefault();
  };

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return;
    if (!state.draft) return;
    if (e.key === "Escape") {
      // Swallow Escape so a surrounding popover/dialog stays open when cancelling a cell edit.
      e.preventDefault();
      e.stopPropagation();
      draftSettledRef.current = true;
      dispatch({ type: "settle" });
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      draftSettledRef.current = true;
      commitDraft(state.draft, e.currentTarget.value);
      const nextCell = afterCommit(state.draft.cell, e.key, e.shiftKey, size);
      dispatch({ type: "settle" });
      dispatch({ type: "focus", cell: nextCell });
    }
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = (e.target as HTMLElement).closest<HTMLElement>("[data-grid-cell]");
    if (!target) return;
    const coord = parseCellAttr(target.dataset.gridCell);
    if (!coord) return;
    // Ignore pointer down inside the inline editor's frame so text selection works normally.
    if ((e.target as HTMLElement).closest("[data-control]")) return;

    dispatch({ type: "focus", cell: coord, shift: e.shiftKey });
    target.focus({ preventScroll: true });

    const onMove = (ev: globalThis.PointerEvent) => {
      const under = document
        .elementFromPoint(ev.clientX, ev.clientY)
        ?.closest<HTMLElement>("[data-grid-cell]");
      const next = parseCellAttr(under?.dataset.gridCell);
      if (next) dispatch({ type: "paint", cell: next });
    };
    const onUp = () => {
      removeEventListener("pointermove", onMove);
      removeEventListener("pointerup", onUp);
    };
    addEventListener("pointermove", onMove);
    addEventListener("pointerup", onUp);
  };

  const onDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>("[data-grid-cell]");
    if (!target) return;
    const coord = parseCellAttr(target.dataset.gridCell);
    if (!coord || !canEditCell(coord)) return;
    dispatch({ type: "focus", cell: coord });
    beginEdit(coord);
  };

  const onCopy = (e: ClipboardEvent<HTMLDivElement>) => {
    if (state.draft || !bounds) return;
    const text = toTsv(bounds, (coord) => {
      const row = rows[coord.row];
      const col = columns[coord.col];
      return row && col ? getCell(row, col, coord).value : "";
    });
    e.preventDefault();
    e.clipboardData.setData("text/plain", text);
  };

  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    if (state.draft || !bounds) return;
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    e.preventDefault();
    commitBlock({ row: bounds.top, col: bounds.left }, fromTsv(text));
  };

  const tabbableCell = state.active ?? { row: 0, col: 0 };

  return (
    <div
      ref={rootRef}
      role="grid"
      aria-label={ariaLabel}
      aria-multiselectable="true"
      aria-rowcount={rows.length + 1}
      aria-colcount={columns.length}
      className={className ? `pe-grid ${className}` : "pe-grid"}
      style={height !== undefined ? { height } : undefined}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      onCopy={onCopy}
      onPaste={onPaste}
    >
      {notice ? (
        <div
          className="pe-grid-notice"
          role="status"
          data-grid-notice=""
          data-tone="alarm"
          data-wash=""
        >
          {notice}
        </div>
      ) : null}

      <Scroll className="pe-grid-scroller">
        <GridBody
          count={rows.length}
          rowHeight={rowHeight}
          headHeight={headHeight}
          widths={widths}
          pinnedWidth={pinnedWidth}
          overscan={overscan}
          initialRect={initialRect}
          getItemKey={getItemKey}
          keepRows={[activeRow, draftRow]}
          keepCols={[
            state.active?.col ?? null,
            state.draft?.cell.col ?? null,
            ...pins.map((left, i) => (left === null ? null : i)),
          ]}
          reveal={reveal}
        >
          {(virtualItems, totalSize, cols) => (
            <>
              <div
                className="pe-grid-headrow"
                role="row"
                aria-rowindex={1}
                style={{
                  gridTemplateColumns: template,
                  gridTemplateRows: `repeat(${headRow}, ${headerHeight}px)`,
                  width: totalWidth,
                }}
              >
                {bands?.map((band) => (
                  <div
                    key={band.key}
                    role="presentation"
                    className="pe-grid-band"
                    style={{ gridColumn: `${band.from + 1} / ${band.to + 2}` }}
                  >
                    <span style={{ left: pinnedWidth }}>{band.node}</span>
                  </div>
                ))}
                {cols.map((colIndex) => {
                  const col = columns[colIndex]!;
                  const left = pins[colIndex] ?? undefined;
                  return (
                    <div
                      key={col.key}
                      role="columnheader"
                      aria-colindex={colIndex + 1}
                      aria-label={col.head === undefined ? undefined : col.label}
                      className="pe-grid-headcell"
                      data-grid-pinned={col.pinned ? "" : undefined}
                      data-ground={col.pinned ? "recess" : undefined}
                      style={{
                        gridColumn: colIndex + 1,
                        gridRow: col.pinned ? `1 / ${headRow + 1}` : headRow,
                        left,
                      }}
                    >
                      {col.head ?? <span>{col.label}</span>}
                      {col.unit ? <span className="text-ink-mute">{col.unit}</span> : null}
                    </div>
                  );
                })}
              </div>
              {rows.length === 0 && empty ? <div className="pe-grid-empty">{empty}</div> : null}
              <div className="pe-grid-rows" style={{ height: totalSize, width: totalWidth }}>
                {virtualItems.map((item) => {
                  const row = rows[item.index];
                  if (!row) return null;
                  const rowId = getRowId(row);
                  const locked = isRowLocked?.(row) ?? false;
                  return (
                    <div
                      key={rowId}
                      role="row"
                      aria-rowindex={item.index + 2}
                      className="pe-grid-row"
                      data-subject={rowId}
                      data-grid-locked={locked ? "" : undefined}
                      {...rowAttrs?.(row)}
                      style={{
                        gridTemplateColumns: template,
                        transform: `translateY(${item.start - headHeight}px)`,
                        height: rowHeight,
                      }}
                    >
                      {cols.map((colIndex) => {
                        const col = columns[colIndex]!;
                        const coord: GridCellCoord = { row: item.index, col: colIndex };
                        const cell = getCell(row, col, coord);
                        const isActive = sameCell(state.active, coord);
                        const isSelected = state.anchor !== null && inBounds(bounds, coord);
                        const editing =
                          state.draft?.rowId === rowId && state.draft.columnKey === col.key
                            ? state.draft
                            : null;
                        const refused =
                          refusal !== null &&
                          refusal.rowId === rowId &&
                          refusal.columnKey === col.key;
                        const displayValue = col.format ? col.format(cell.value, row) : cell.value;
                        const driftText = cell.drift
                          ? (cell.drift.label ??
                            `${cell.drift.holder ?? "Revit"}: ${cell.drift.value}`)
                          : null;
                        const settle = () => {
                          draftSettledRef.current = true;
                          dispatch({ type: "settle" });
                        };

                        return (
                          <div
                            key={col.key}
                            role="gridcell"
                            aria-colindex={colIndex + 1}
                            // Ground's selection wash; a damage ring and fill paint above it.
                            aria-selected={isSelected || isActive}
                            aria-label={
                              cell.drift
                                ? `${col.label}: ${displayValue} (${cell.drift.holder ?? "Revit"} has ${cell.drift.value})`
                                : undefined
                            }
                            aria-description={cell.hint}
                            tabIndex={sameCell(tabbableCell, coord) ? 0 : -1}
                            className="pe-grid-cell"
                            style={{ gridColumn: colIndex + 1, left: pins[colIndex] ?? undefined }}
                            data-hint={cell.hint}
                            data-grid-cell={`${item.index}:${colIndex}`}
                            data-grid-kind={col.kind ?? "text"}
                            data-grid-pinned={col.pinned ? "" : undefined}
                            data-ground={col.pinned ? "recess" : undefined}
                            data-grid-active={isActive ? "" : undefined}
                            data-grid-landed={
                              landed?.rowId === rowId && landed.columnKey === col.key
                                ? ""
                                : undefined
                            }
                            data-grid-edge={
                              isSelected && bounds ? edgesOf(bounds, coord) : undefined
                            }
                            data-grid-pending={cell.pending ? "" : undefined}
                            data-grid-drift={cell.drift ? cell.drift.value : undefined}
                            data-grid-refused={refused ? "" : undefined}
                            // Revit drift and a Host refusal are the one alarm (ground's damage).
                            data-damage={cell.drift || refused ? "" : undefined}
                            // Unsaved is write's bold; Pea's stage wears ground's pea tone and wash.
                            data-staged={cell.stagedBy}
                            data-tone={cell.stagedBy === "pea" ? "pea" : undefined}
                            data-wash={cell.stagedBy === "pea" ? "" : undefined}
                            onFocus={() => {
                              if (
                                !state.draft &&
                                state.anchor === null &&
                                !sameCell(state.active, coord)
                              ) {
                                dispatch({ type: "focus", cell: coord });
                              }
                            }}
                            onKeyDown={onCellKeyDown}
                          >
                            {editing ? (
                              <>
                                <Field damage={Boolean(editing.refused)}>
                                  <input
                                    aria-label={`${col.label} value`}
                                    aria-invalid={editing.refused ? "true" : undefined}
                                    value={editing.text}
                                    autoFocus
                                    readOnly={cell.pick !== undefined}
                                    onChange={(ev) =>
                                      dispatch({ type: "draft", text: ev.target.value })
                                    }
                                    onFocus={(ev) => {
                                      if (cell.pick)
                                        return document
                                          .getElementById(pickId)
                                          ?.showPopover?.({ source: ev.currentTarget });
                                      if (editing.text.length <= 1) {
                                        ev.currentTarget.setSelectionRange(
                                          editing.text.length,
                                          editing.text.length,
                                        );
                                      } else {
                                        ev.currentTarget.select();
                                      }
                                    }}
                                    onKeyDown={onInputKeyDown}
                                    onBlur={(ev) => {
                                      // A picker holds focus while it is open; its close settles.
                                      if (!state.draft || draftSettledRef.current || cell.pick)
                                        return;
                                      commitDraft(state.draft, ev.currentTarget.value);
                                      settle();
                                    }}
                                  />
                                </Field>
                                {cell.pick ? (
                                  <Popover
                                    id={pickId}
                                    label={col.label}
                                    trigger={() => null}
                                    onToggle={(open) => open || draftSettledRef.current || settle()}
                                  >
                                    {cell.pick((text) => {
                                      commitDraft(editing, text);
                                      settle();
                                    })}
                                  </Popover>
                                ) : null}
                                {editing.refused ? (
                                  <span
                                    className="pe-grid-refusal-note"
                                    role="alert"
                                    data-tone="alarm"
                                  >
                                    {editing.refused}
                                  </span>
                                ) : null}
                              </>
                            ) : (
                              <>
                                <span className="pe-grid-cell-value">{displayValue}</span>
                                {driftText !== null ? (
                                  <span className="pe-grid-drift-badge" data-tone="alarm">
                                    {driftText}
                                  </span>
                                ) : null}
                                {cell.trail}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </GridBody>
      </Scroll>
    </div>
  );
}
