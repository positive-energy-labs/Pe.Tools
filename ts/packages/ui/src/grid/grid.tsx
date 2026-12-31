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
  type Ref,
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
  canTriggerGridUndo,
  clampCell,
  clearIntentOf,
  edgesOf,
  fromTsv,
  inBounds,
  initialGridState,
  isPrintableKey,
  planFill,
  planGridReveal,
  planPaste,
  reduceGrid,
  resolveGridSelection,
  sameCell,
  toTsv,
  type GridAction,
  type GridBounds,
  type GridCellAddress,
  type GridCellCoord,
  type GridDraft,
  type GridEditIntent,
  type GridRevealTarget,
  type GridSize,
  type GridState,
} from "./grid-core.ts";

export type GridColumnKind = "text" | "number";
export type GridStagedBy = "human" | "pea" | "device";

export interface GridColumn<TRow> {
  readonly key: string;
  readonly label: string;
  readonly width: number;
  readonly unit?: string;
  readonly kind?: GridColumnKind;
  readonly editable?: boolean;
  readonly format?: (value: string, row: TRow) => string;
  readonly pinned?: boolean;
  readonly head?: ReactNode;
}

export interface GridBand {
  readonly key: string;
  readonly from: number;
  readonly to: number;
  readonly node: ReactNode;
}

export interface GridCellDrift {
  readonly value: string;
  readonly holder?: string;
  readonly label?: string;
}

export interface GridCellData {
  readonly value: string;
  readonly priorValue?: string;
  readonly proposal?: string;
  readonly stagedBy?: GridStagedBy;
  readonly pending?: boolean;
  readonly drift?: GridCellDrift | null;
  readonly editable?: boolean;
  readonly lockReason?: string;
  readonly hint?: string;
  readonly trail?: ReactNode;
  readonly pick?: (choose: (text: string) => void) => ReactNode;
}

export interface GridCellEdit {
  readonly rowId: string;
  readonly columnKey: string;
  readonly coord: GridCellCoord;
  readonly value: string;
  readonly intent: GridEditIntent;
  readonly locked?: boolean;
  readonly lockReason?: string;
}

export type { GridCellAddress, GridRevealTarget } from "./grid-core.ts";

export interface GridHandle {
  readonly restoreSelection: (cell?: GridCellAddress | null) => boolean;
  readonly revealCell: (target: GridRevealTarget) => boolean;
  readonly clearSelection: (intent?: Exclude<GridEditIntent, "value">) => void;
  readonly getSelectedCell: () => GridCellAddress | null;
}

export interface GridRefusal {
  readonly id: string | number;
  readonly rowId: string;
  readonly columnKey: string;
  readonly text: string;
  readonly reason: string;
  readonly cells?: readonly Omit<GridRefusal, "id" | "cells">[];
}

export const gridRefusalOf = (
  refused: readonly Omit<GridRefusal, "id" | "cells">[],
): GridRefusal | null => {
  const [first, ...rest] = refused;
  if (!first) return null;
  const others = [...new Set(rest.map((r) => r.reason))].filter((r) => r !== first.reason);
  return {
    ...first,
    id: crypto.randomUUID(),
    cells: refused,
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
  readonly ref?: Ref<GridHandle>;
  readonly columns: readonly GridColumn<TRow>[];
  readonly rows: readonly TRow[];
  readonly getRowId: (row: TRow) => string;
  readonly getCell: (row: TRow, column: GridColumn<TRow>, coord: GridCellCoord) => GridCellData;
  readonly isRowLocked?: (row: TRow) => boolean;
  readonly onCommit?: (edits: readonly GridCellEdit[]) => void | Promise<void>;
  readonly onUndo?: () => void | Promise<void>;
  readonly onRefusal?: (refusal: GridRefusal, edits: readonly GridCellEdit[]) => void;
  readonly refusal?: GridRefusal | null;
  readonly bands?: readonly GridBand[];
  readonly landed?: GridCellAddress | null;
  readonly reveal?: GridRevealTarget | null;
  readonly selectedCell?: GridCellAddress | null;
  readonly rowAttrs?: (row: TRow) => Readonly<Record<`data-${string}`, string | undefined>>;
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

const DEFAULT_ROW_HEIGHT = 24;
const DEFAULT_HEADER_HEIGHT = 28;
const DEFAULT_OVERSCAN = 6;
const DEFAULT_PAGE_SIZE = 16;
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

interface GridScrollTarget {
  readonly row: number;
  readonly col?: number;
}

interface GridBodyProps {
  readonly count: number;
  readonly rowHeight: number;
  readonly headHeight: number;
  readonly widths: readonly number[];
  readonly pinnedWidth: number;
  readonly overscan: number;
  readonly initialRect: { readonly width: number; readonly height: number };
  readonly getItemKey: (index: number) => string;
  readonly keepRows: readonly (number | null)[];
  readonly keepCols: readonly (number | null)[];
  readonly reveal: RefObject<((cell: GridScrollTarget) => void) | null>;
  readonly children: (
    items: readonly VirtualItem[],
    totalSize: number,
    cols: readonly number[],
  ) => ReactNode;
}

function useKeeping(keep: readonly (number | null)[], count: number) {
  const key = keep.filter((i) => i !== null).join();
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
      if (cell.col !== undefined) across.scrollToIndex(cell.col);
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
  ref,
  columns,
  rows,
  getRowId,
  getCell,
  isRowLocked,
  onCommit,
  onUndo,
  onRefusal,
  refusal = null,
  bands,
  landed = null,
  reveal: revealProp = null,
  selectedCell = undefined,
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
  const [localRefusal, setLocalRefusal] = useState<GridRefusal | null>(null);
  const [noteHidden, setNoteHidden] = useState(false);
  const [imperativeReveal, setImperativeReveal] = useState<GridRevealTarget | null>(null);
  const [focusNonce, setFocusNonce] = useState(0);
  const reveal = useRef<((cell: GridScrollTarget) => void) | null>(null);
  const pickId = useId();
  const claimFocus = useRef(false);
  const located = useRef<string | null>(null);
  const revealedRef = useRef<string | null>(null);
  const selectedPropRef = useRef<string | null | undefined>(undefined);
  const lastActiveIdRef = useRef<GridCellIdentity | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const lastRefusalId = useRef<string | number | null>(null);
  const hadDraft = useRef(false);
  const draftSettledRef = useRef(false);

  const getCellRef = useRef(getCell);
  getCellRef.current = getCell;
  const getRowIdRef = useRef(getRowId);
  getRowIdRef.current = getRowId;
  const onUndoRef = useRef(onUndo);
  onUndoRef.current = onUndo;
  const onRefusalRef = useRef(onRefusal);
  onRefusalRef.current = onRefusal;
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
  const activeReveal = revealProp ?? imperativeReveal;
  const revealPlan = planGridReveal(
    activeReveal,
    rowIndexById,
    colIndexByKey,
    state.active?.col ?? null,
  );
  const revealRow = revealPlan?.row;
  const revealCol = revealPlan?.col;
  const activeRefusal = refusal ?? localRefusal;
  const refusedCells = activeRefusal ? (activeRefusal.cells ?? [activeRefusal]) : [];
  const refusalOf = (rowId: string, columnKey: string) =>
    refusedCells.find((r) => r.rowId === rowId && r.columnKey === columnKey) ?? null;
  if (tracked.activeId) lastActiveIdRef.current = tracked.activeId;
  const getItemKey = useCallback((index: number) => getRowIdRef.current(rows[index]!), [rows]);
  const initialRect = useMemo(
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
    (draft: GridDraft, rawText: string) => {
      const coord = draft.cell;
      const row = rows[coord.row];
      const col = columns[coord.col];
      if (!row || !col || !canEditCell(coord)) return;
      const cell = getCellRef.current(row, col, coord);
      const baseline = draft.originalValue ?? cell.value;
      if (rawText === baseline && cell.proposal === undefined) return;
      setNotice(null);
      setLocalRefusal(null);
      commitEdits([
        { rowId: draft.rowId, columnKey: draft.columnKey, coord, value: rawText, intent: "value" },
      ]);
    },
    [rows, columns, canEditCell, commitEdits],
  );

  const commitBlock = useCallback(
    (
      targetBounds: GridBounds,
      matrix: readonly (readonly string[])[],
      intentForCell: (cell: GridCellData) => GridEditIntent = () => "value",
      opts?: { readonly skipEmpty?: boolean; readonly allowPartial?: boolean },
    ) => {
      const planned = planPaste({
        bounds: targetBounds,
        matrix,
        size,
        isLocked: (coord) => !canEditCell(coord),
        skipEmpty: opts?.skipEmpty,
      });
      if (planned.cells.length === 0) return;
      const allEdits: GridCellEdit[] = [];
      const refusedItems: Omit<GridRefusal, "id">[] = [];
      for (const item of planned.cells) {
        const row = rows[item.coord.row]!;
        const col = columns[item.coord.col]!;
        const rowId = getRowIdRef.current(row);
        const cell = getCellRef.current(row, col, item.coord);
        const locked = !canEditCell(item.coord);
        const lockReason = locked
          ? (cell.lockReason ??
            cell.hint ??
            (isRowLocked?.(row) ? "Row is locked" : `${col.label} is read-only`))
          : undefined;
        allEdits.push({
          rowId,
          columnKey: col.key,
          coord: item.coord,
          value: item.value,
          intent: intentForCell(cell),
          ...(locked ? { locked: true, lockReason } : {}),
        });
        if (locked) {
          refusedItems.push({
            rowId,
            columnKey: col.key,
            text: item.value,
            reason: lockReason!,
          });
        }
      }
      if (refusedItems.length > 0) {
        const blockRefusal = gridRefusalOf(refusedItems);
        const unlocked = opts?.allowPartial ? allEdits.filter((e) => !e.locked) : [];
        const n = refusedItems.length;
        if (opts?.allowPartial)
          setNotice(
            `Skipped ${n} locked ${n === 1 ? "cell" : "cells"} (${refusedItems[0]!.reason})`,
          );
        if (unlocked.length) return (setLocalRefusal(null), commitEdits(unlocked));
        if (blockRefusal) {
          setLocalRefusal(blockRefusal);
          onRefusalRef.current?.(blockRefusal, allEdits);
        }
        return;
      }
      setNotice(null);
      setLocalRefusal(null);
      commitEdits(allEdits);
    },
    [size, rows, columns, isRowLocked, canEditCell, commitEdits],
  );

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

  useEffect(() => {
    if (refusal) setLocalRefusal(null);
  }, [refusal]);

  useEffect(() => {
    if (revealProp) setImperativeReveal(null);
  }, [revealProp]);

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

  const revealResolved = activeReveal !== null && revealPlan !== null;
  const revealKey = revealResolved
    ? `${activeReveal.rowId}\n${activeReveal.columnKey ?? ""}\n${revealPlan.focus ? "1" : "0"}`
    : null;
  useLayoutEffect(() => {
    const was = revealedRef.current;
    revealedRef.current = revealKey;
    if (revealKey === null || revealKey === was || !revealPlan) return;
    if (rows.length > 0) {
      reveal.current?.(
        revealPlan.col !== undefined
          ? { row: revealPlan.row, col: revealPlan.col }
          : { row: revealPlan.row },
      );
    }
    if (revealPlan.focusCoord) {
      claimFocus.current = true;
      dispatch({ type: "focus", cell: revealPlan.focusCoord });
      setFocusNonce((n) => n + 1);
    }
  });

  const selectedCoord = resolveGridSelection(selectedCell, rowIndexById, colIndexByKey);
  const selectedKey =
    selectedCell && selectedCoord ? `${selectedCell.rowId}\n${selectedCell.columnKey}` : null;
  useLayoutEffect(() => {
    const was = selectedPropRef.current;
    selectedPropRef.current = selectedKey;
    if (selectedKey === null || selectedKey === was || !selectedCoord) return;
    if (was !== undefined) {
      claimFocus.current = true;
      setFocusNonce((n) => n + 1);
    }
    dispatch({ type: "focus", cell: selectedCoord });
  }, [selectedKey, selectedCoord, dispatch]);

  useLayoutEffect(() => {
    const closing = hadDraft.current && state.draft === null;
    hadDraft.current = state.draft !== null;
    if (!state.active || state.draft) return;
    const within =
      closing || claimFocus.current || rootRef.current?.contains(document.activeElement);
    claimFocus.current = false;
    if (rows.length > 0 && within) reveal.current?.(state.active);
    const el = rootRef.current?.querySelector<HTMLElement>(
      `[data-grid-cell="${state.active.row}:${state.active.col}"]`,
    );
    if (within && el && document.activeElement !== el) {
      el.focus({ preventScroll: true });
    }
  }, [state.active, state.draft, rows.length, landedKey, focusNonce]);

  useImperativeHandle(
    ref,
    () => ({
      restoreSelection: (cell) => {
        const coord = resolveGridSelection(
          cell ?? lastActiveIdRef.current ?? tracked.activeId,
          rowIndexById,
          colIndexByKey,
        );
        if (!coord) return false;
        claimFocus.current = true;
        if (rows.length > 0) reveal.current?.(coord);
        dispatch({ type: "focus", cell: coord });
        setFocusNonce((n) => n + 1);
        return true;
      },
      revealCell: (target) => {
        const plan = planGridReveal(target, rowIndexById, colIndexByKey, state.active?.col ?? null);
        if (!plan) return false;
        setImperativeReveal(target);
        if (rows.length > 0) {
          reveal.current?.(
            plan.col !== undefined ? { row: plan.row, col: plan.col } : { row: plan.row },
          );
        }
        if (plan.focusCoord) {
          claimFocus.current = true;
          dispatch({ type: "focus", cell: plan.focusCoord });
          setFocusNonce((n) => n + 1);
        }
        return true;
      },
      clearSelection: (intent) => {
        if (!bounds) return;
        commitBlock(
          bounds,
          [[""]],
          (cell) => intent ?? clearIntentOf(cell.stagedBy !== undefined, false),
        );
      },
      getSelectedCell: () => {
        const current = identityOf(state.active) ?? lastActiveIdRef.current;
        return current ? { rowId: current.rowId, columnKey: current.columnKey } : null;
      },
    }),
    [
      tracked.activeId,
      rowIndexById,
      colIndexByKey,
      rows.length,
      dispatch,
      state.active,
      bounds,
      commitBlock,
      identityOf,
    ],
  );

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

  useEffect(() => setNoteHidden(false), [activeRowId, activeColKey, activeRefusal?.id]);

  useEffect(() => {
    if (!activeRefusal || activeRefusal.id === lastRefusalId.current) return;
    if (state.draft !== null) return;
    const rowIndex = rowIndexById.get(activeRefusal.rowId);
    const colIndex = colIndexByKey.get(activeRefusal.columnKey);
    if (rowIndex === undefined || colIndex === undefined) return;
    const row = rows[rowIndex];
    const col = columns[colIndex];
    if (!row || !col) return;
    lastRefusalId.current = activeRefusal.id;
    const coord: GridCellCoord = { row: rowIndex, col: colIndex };
    claimFocus.current = true;
    dispatch({ type: "focus", cell: coord });
    setFocusNonce((n) => n + 1);
    if (!canEditCell(coord)) return;
    draftSettledRef.current = false;
    dispatch({
      type: "edit",
      text: activeRefusal.text,
      refused: activeRefusal.cells?.[0]?.reason ?? activeRefusal.reason,
      rowId: activeRefusal.rowId,
      columnKey: activeRefusal.columnKey,
      originalValue: getCellRef.current(row, col, coord).value,
    });
  }, [
    activeRefusal,
    state.draft,
    rowIndexById,
    colIndexByKey,
    rows,
    columns,
    canEditCell,
    dispatch,
  ]);

  const beginEdit = (cell: GridCellCoord, text?: string): boolean => {
    if (!canEditCell(cell)) return false;
    const row = rows[cell.row]!;
    const col = columns[cell.col]!;
    const currentValue = getCell(row, col, cell).value;
    draftSettledRef.current = false;
    setLocalRefusal(null);
    dispatch({
      type: "edit",
      text: text ?? currentValue,
      rowId: getRowId(row),
      columnKey: col.key,
      originalValue: currentValue,
    });
    return true;
  };

  const at =
    (run: (active: GridCellCoord, e: KeyboardEvent) => unknown) =>
    (e: KeyboardEvent): unknown =>
      state.draft || !state.active ? false : run(state.active, e);
  const move = (key: string, shift = false, ctrl = false) =>
    at(() => {
      const action = { type: "key" as const, key, shift, ctrl, size };
      const next = reduceGrid(state, action);
      if (next === state) return false;
      setLocalRefusal(null);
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
  const clear = (explicitClear: boolean) =>
    at(() => {
      if (!bounds) return false;
      commitBlock(bounds, [[""]], (cell) =>
        clearIntentOf(cell.stagedBy !== undefined, explicitClear),
      );
    });
  const fill = (dir: "down" | "right") =>
    at(() => {
      const p =
        bounds && planFill(bounds, dir, (c) => getCell(rows[c.row]!, columns[c.col]!, c).value);
      if (!p) return false;
      commitBlock(p.target, p.matrix, () => "value", { allowPartial: true });
    });
  const keys: Bindings = {
    Enter: enter(false),
    "Shift+Enter": enter(true),
    F2: at((active) => void beginEdit(active)),
    Delete: clear(false),
    Backspace: clear(false),
    "Shift+Delete": clear(true),
    "Shift+Backspace": clear(true),
    "Mod+D": fill("down"),
    "Mod+R": fill("right"),
    "Mod+Z": (e) => {
      const inTextControl =
        e.target instanceof Element &&
        Boolean(
          e.target.closest(
            "input, textarea, select, [contenteditable=''], [contenteditable='true']",
          ),
        );
      if (
        !canTriggerGridUndo({
          hasHandler: Boolean(onUndoRef.current),
          editing: state.draft !== null,
          shiftKey: e.shiftKey,
          inTextControl,
        })
      ) {
        return false;
      }
      setLocalRefusal(null);
      void onUndoRef.current!();
    },
    Tab: move("Tab"),
    "Shift+Tab": move("Tab", true),
    Escape: at(() => {
      const showingNote =
        !noteHidden &&
        activeRowId !== null &&
        activeColKey !== null &&
        Boolean(refusalOf(activeRowId, activeColKey));
      if (localRefusal || notice || showingNote) {
        if (showingNote && !localRefusal) setNoteHidden(true);
        setLocalRefusal(null);
        setNotice(null);
        if (state.anchor) dispatch({ type: "key", key: "Escape", shift: false, ctrl: false, size });
        return;
      }
      const action = { type: "key" as const, key: "Escape", shift: false, ctrl: false, size };
      const next = reduceGrid(state, action);
      if (next === state) return false;
      dispatch(action);
    }),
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

  const onCellKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(e) || state.draft || !state.active) return;
    if (!isPrintableKey(e) || e.key === " ") return;
    if (beginEdit(state.active, e.key)) e.preventDefault();
  };

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return;
    if (!state.draft) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      draftSettledRef.current = true;
      if (state.draft.refused) setNoteHidden(true);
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
    if ((e.target as HTMLElement).closest("[data-control]")) return;

    setLocalRefusal(null);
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
    commitBlock(bounds, fromTsv(text), () => "value", { skipEmpty: true, allowPartial: true });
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
          keepRows={[activeRow, draftRow, revealRow ?? null]}
          keepCols={[
            state.active?.col ?? null,
            state.draft?.cell.col ?? null,
            revealCol ?? null,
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
                  const rowRevealed =
                    revealResolved &&
                    activeReveal.rowId === rowId &&
                    activeReveal.columnKey === undefined;
                  return (
                    <div
                      key={rowId}
                      role="row"
                      aria-rowindex={item.index + 2}
                      className="pe-grid-row"
                      data-subject={rowId}
                      data-grid-locked={locked ? "" : undefined}
                      data-grid-revealed={rowRevealed ? "" : undefined}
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
                        const ro = locked || !(cell.editable ?? col.editable !== false);
                        const isActive = sameCell(state.active, coord);
                        const isSelected = state.anchor !== null && inBounds(bounds, coord);
                        const editing =
                          state.draft?.rowId === rowId && state.draft.columnKey === col.key
                            ? state.draft
                            : null;
                        const cellRefusal = refusalOf(rowId, col.key);
                        const refused = cellRefusal !== null;
                        const cellRevealed =
                          revealResolved &&
                          activeReveal.rowId === rowId &&
                          activeReveal.columnKey === col.key;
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
                            aria-selected={isSelected || isActive}
                            aria-readonly={ro ? "true" : undefined}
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
                            data-grid-revealed={cellRevealed ? "" : undefined}
                            data-grid-edge={
                              isSelected && bounds ? edgesOf(bounds, coord) : undefined
                            }
                            data-grid-pending={cell.pending ? "" : undefined}
                            data-grid-drift={cell.drift ? cell.drift.value : undefined}
                            data-grid-refused={refused ? "" : undefined}
                            data-damage={cell.drift || refused ? "" : undefined}
                            data-staged={cell.stagedBy}
                            data-proposal={cell.proposal !== undefined ? "" : undefined}
                            data-contest={
                              cell.proposal !== undefined && cell.stagedBy ? "" : undefined
                            }
                            data-tone={
                              cell.stagedBy === "pea" || cell.proposal !== undefined
                                ? "pea"
                                : undefined
                            }
                            data-wash={
                              cell.stagedBy === "pea" || cell.proposal !== undefined
                                ? ""
                                : undefined
                            }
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
                                      if (!state.draft || draftSettledRef.current || cell.pick)
                                        return;
                                      state.draft.refused ||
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
                                {cell.priorValue !== undefined ? (
                                  <span className="pe-grid-cell-prior">
                                    <span className="pe-grid-cell-old">
                                      {`${cell.priorValue || "blank"} `}
                                    </span>
                                    <span className="pe-grid-cell-arrow">→</span>
                                  </span>
                                ) : null}
                                <span className="pe-grid-cell-value">
                                  {displayValue ||
                                    (cell.stagedBy || cell.proposal !== undefined || cell.pending
                                      ? "blank"
                                      : "")}
                                </span>
                                {cell.proposal !== undefined && cell.stagedBy ? (
                                  <span className="pe-grid-cell-proposal" data-tone="pea">
                                    {`pea: ${cell.proposal || "blank"}`}
                                  </span>
                                ) : null}
                                {driftText !== null ? (
                                  <span className="pe-grid-drift-badge" data-tone="alarm">
                                    {driftText}
                                  </span>
                                ) : null}
                                {cell.trail}
                                {cellRefusal && isActive && !state.draft && !noteHidden ? (
                                  <span
                                    className="pe-grid-refusal-note"
                                    role="alert"
                                    data-tone="alarm"
                                  >
                                    {cellRefusal.reason}
                                  </span>
                                ) : null}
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
