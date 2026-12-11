/**
 * Clean-room virtualized 2D Excel grid on `@tanstack/react-virtual` + pure `grid-core` reducer.
 * Host-first state split: the grid owns only cursor, range selection, inline draft, and TSV
 * clipboard; commits, async Host refusals, drift, provenance, and undo/redo live in caller props.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import {
  afterCommit,
  boundsOf,
  edgesOf,
  fromTsv,
  inBounds,
  initialGridState,
  isPrintableKey,
  reduceGrid,
  sameCell,
  toTsv,
  type GridCellCoord,
  type GridSize,
} from "./grid-core.ts";

export type GridColumnKind = "text" | "number";
export type GridStagedBy = "human" | "pea";

export interface GridColumn<TRow> {
  readonly key: string;
  readonly label: string;
  readonly width: number;
  readonly unit?: string;
  readonly kind?: GridColumnKind;
  readonly editable?: boolean;
  readonly format?: (value: string, row: TRow) => string;
}

export interface GridCellDrift {
  readonly revitValue: string;
  /** Optional custom short badge text; defaults to `Revit: ${revitValue}`. */
  readonly label?: string;
}

export interface GridCellData {
  readonly value: string;
  readonly stagedBy?: GridStagedBy;
  readonly pending?: boolean;
  readonly drift?: GridCellDrift | null;
  readonly refused?: string | null;
  readonly editable?: boolean;
}

export interface GridCellEdit {
  readonly rowId: string;
  readonly columnKey: string;
  readonly coord: GridCellCoord;
  readonly value: string;
}

export interface GridRefusal {
  /** Monotonic or unique identifier so each async refusal reopens the draft once. */
  readonly id: string | number;
  readonly rowId: string;
  readonly columnKey: string;
  readonly text: string;
  readonly reason: string;
}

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
  readonly onCommitCell?: (edit: GridCellEdit) => void | Promise<void>;
  readonly onCommitBatch?: (edits: readonly GridCellEdit[]) => void | Promise<void>;
  readonly refusal?: GridRefusal | null;
  readonly onActiveCellChange?: (active: GridActiveCell<TRow> | null) => void;
  readonly onActiveRowChange?: (rowId: string | null) => void;
  readonly renderPreviewCard?: (active: GridActiveCell<TRow> | null) => ReactNode;
  readonly ariaLabel?: string;
  readonly rowHeight?: number;
  readonly headerHeight?: number;
  readonly overscan?: number;
  readonly pageSize?: number;
  readonly statusSummary?: ReactNode;
  readonly refusalCount?: number;
  readonly showBar?: boolean;
  readonly height?: number | string;
  readonly className?: string;
}

export interface GridPreviewCardProps {
  readonly children?: ReactNode;
  readonly emptyText?: string;
  readonly className?: string;
}

/** Stable-height preview/detail card container that reserves layout room across hover/focus changes. */
export function GridPreviewCard({
  children,
  emptyText = "Select a cell to inspect details.",
  className,
}: GridPreviewCardProps) {
  return (
    <div className={className ? `pe-grid-card ${className}` : "pe-grid-card"}>
      {children ?? <p className="pe-grid-card-empty">{emptyText}</p>}
    </div>
  );
}

const DEFAULT_ROW_HEIGHT = 28;
const DEFAULT_HEADER_HEIGHT = 28;
const DEFAULT_OVERSCAN = 6;
const DEFAULT_PAGE_SIZE = 16;

function parseCellAttr(value: string | undefined): GridCellCoord | null {
  if (!value) return null;
  const parts = value.split(":");
  if (parts.length !== 2) return null;
  const row = Number(parts[0]);
  const col = Number(parts[1]);
  if (!Number.isInteger(row) || !Number.isInteger(col)) return null;
  return { row, col };
}

export function Grid<TRow>({
  columns,
  rows,
  getRowId,
  getCell,
  isRowLocked,
  onCommitCell,
  onCommitBatch,
  refusal = null,
  onActiveCellChange,
  onActiveRowChange,
  renderPreviewCard,
  ariaLabel = "Data grid",
  rowHeight = DEFAULT_ROW_HEIGHT,
  headerHeight = DEFAULT_HEADER_HEIGHT,
  overscan = DEFAULT_OVERSCAN,
  pageSize = DEFAULT_PAGE_SIZE,
  statusSummary,
  refusalCount = 0,
  showBar = true,
  height,
  className,
}: GridProps<TRow>) {
  const [state, dispatch] = useReducer(reduceGrid, initialGridState);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const lastRefusalId = useRef<string | number | null>(null);
  const hadDraft = useRef(false);
  const draftSettledRef = useRef(false);

  const size: GridSize = useMemo(
    () => ({ rows: rows.length, cols: columns.length, pageSize }),
    [rows.length, columns.length, pageSize],
  );
  const template = useMemo(() => columns.map((c) => `${c.width}px`).join(" "), [columns]);
  const totalWidth = useMemo(() => columns.reduce((sum, c) => sum + c.width, 0), [columns]);
  const bounds = boundsOf(state);
  const activeRow = state.active?.row ?? null;

  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => rowHeight,
    overscan,
    scrollMargin: headerHeight,
    initialRect: { width: Math.max(totalWidth, 320), height: rowHeight * pageSize },
    getItemKey: (index) => getRowId(rows[index]!),
    // Keep the focused row mounted regardless of scroll offset so keyboard focus never drops.
    rangeExtractor: useCallback(
      (range: Range) => {
        const base = defaultRangeExtractor(range);
        return activeRow !== null && activeRow < rows.length && !base.includes(activeRow)
          ? [...base, activeRow]
          : base;
      },
      [activeRow, rows.length],
    ),
  });

  const canEditCell = useCallback(
    (coord: GridCellCoord): boolean => {
      const row = rows[coord.row];
      const col = columns[coord.col];
      if (!row || !col) return false;
      if (isRowLocked?.(row)) return false;
      const cell = getCell(row, col, coord);
      if (cell.editable !== undefined) return cell.editable;
      return col.editable !== false;
    },
    [rows, columns, isRowLocked, getCell],
  );

  const commitEdits = useCallback(
    (edits: readonly GridCellEdit[]) => {
      if (edits.length === 0) return;
      if (onCommitBatch) {
        void onCommitBatch(edits);
      } else if (onCommitCell) {
        for (const edit of edits) {
          void onCommitCell(edit);
        }
      }
    },
    [onCommitBatch, onCommitCell],
  );

  const commitSingle = useCallback(
    (coord: GridCellCoord, text: string) => {
      const row = rows[coord.row];
      const col = columns[coord.col];
      if (!row || !col || !canEditCell(coord)) return;
      const edit: GridCellEdit = {
        rowId: getRowId(row),
        columnKey: col.key,
        coord,
        value: text.trim(),
      };
      if (onCommitCell) {
        void onCommitCell(edit);
      } else if (onCommitBatch) {
        void onCommitBatch([edit]);
      }
    },
    [rows, columns, canEditCell, getRowId, onCommitCell, onCommitBatch],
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
            rowId: getRowId(row),
            columnKey: col.key,
            coord,
            value: line[dc]!.trim(),
          });
        }
      }
      commitEdits(edits);
    },
    [rows, columns, canEditCell, getRowId, commitEdits],
  );

  // Clamp selection when rows or columns shrink.
  useEffect(() => {
    dispatch({ type: "clamp", size });
  }, [size]);

  // Move DOM focus to the active cell after navigation or when closing an inline editor.
  useLayoutEffect(() => {
    const closing = hadDraft.current && state.draft === null;
    hadDraft.current = state.draft !== null;
    if (!state.active || state.draft) return;
    const within = closing || rootRef.current?.contains(document.activeElement);
    if (rows.length > 0) {
      virtual.scrollToIndex(state.active.row);
    }
    const el = rootRef.current?.querySelector<HTMLElement>(
      `[data-grid-cell="${state.active.row}:${state.active.col}"]`,
    );
    if (within && el && document.activeElement !== el) {
      el.focus({ preventScroll: true });
    }
  }, [state.active, state.draft, rows.length, virtual]);

  // Notify caller when the active row or active cell changes.
  const activeSnapshot: GridActiveCell<TRow> | null = useMemo(() => {
    if (!state.active) return null;
    const row = rows[state.active.row];
    const column = columns[state.active.col];
    if (!row || !column) return null;
    return {
      row,
      rowId: getRowId(row),
      column,
      coord: state.active,
      cell: getCell(row, column, state.active),
    };
  }, [state.active, rows, columns, getRowId, getCell]);

  useEffect(() => {
    onActiveRowChange?.(activeSnapshot?.rowId ?? null);
  }, [activeSnapshot?.rowId, onActiveRowChange]);

  useEffect(() => {
    onActiveCellChange?.(activeSnapshot);
  }, [activeSnapshot, onActiveCellChange]);

  // Reopen the inline draft with the Host's refusal reason when a new async refusal arrives.
  useEffect(() => {
    if (!refusal || refusal.id === lastRefusalId.current) return;
    const rowIndex = rows.findIndex((r) => getRowId(r) === refusal.rowId);
    const colIndex = columns.findIndex((c) => c.key === refusal.columnKey);
    if (rowIndex < 0 || colIndex < 0) return;
    lastRefusalId.current = refusal.id;
    draftSettledRef.current = false;
    dispatch({ type: "focus", cell: { row: rowIndex, col: colIndex } });
    dispatch({ type: "edit", text: refusal.text, refused: refusal.reason });
  }, [refusal, rows, columns, getRowId]);

  const onCellKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (state.draft || !state.active) return;

    if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      if (canEditCell(state.active)) {
        const row = rows[state.active.row]!;
        const col = columns[state.active.col]!;
        draftSettledRef.current = false;
        dispatch({ type: "edit", text: getCell(row, col, state.active).value });
      } else if (e.key === "Enter") {
        dispatch({
          type: "focus",
          cell: afterCommit(state.active, "Enter", e.shiftKey, size),
        });
      }
      return;
    }

    if (isPrintableKey(e) && e.key !== " ") {
      if (canEditCell(state.active)) {
        e.preventDefault();
        draftSettledRef.current = false;
        dispatch({ type: "edit", text: e.key });
      }
      return;
    }

    if ((e.key === "Delete" || e.key === "Backspace") && bounds) {
      e.preventDefault();
      const emptyMatrix = Array.from({ length: bounds.bottom - bounds.top + 1 }, () =>
        Array<string>(bounds.right - bounds.left + 1).fill(""),
      );
      commitBlock({ row: bounds.top, col: bounds.left }, emptyMatrix);
      return;
    }

    // Leave Ctrl/Cmd shortcuts (such as Ctrl+C / Ctrl+V) to browser clipboard events unless handled.
    const ctrl = e.ctrlKey || e.metaKey;
    if (
      ctrl &&
      e.key !== " " &&
      e.key !== "a" &&
      e.key !== "A" &&
      e.key !== "Home" &&
      e.key !== "End"
    ) {
      return;
    }

    const action = {
      type: "key" as const,
      key: e.key,
      shift: e.shiftKey,
      ctrl,
      size,
    };
    const next = reduceGrid(state, action);
    if (next === state) return;
    e.preventDefault();
    const far = e.shiftKey && e.key !== "Tab" ? next.extent : next.active;
    if (far && rows.length > 0) {
      virtual.scrollToIndex(far.row);
    }
    dispatch(action);
  };

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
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
      commitSingle(state.draft.cell, e.currentTarget.value);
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
    // Ignore pointer down inside the active inline input so text selection works normally.
    if ((e.target as HTMLElement).closest(".pe-grid-cell-input")) return;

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

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>("[data-grid-cell]");
    if (!target) return;
    const coord = parseCellAttr(target.dataset.gridCell);
    if (!coord || !canEditCell(coord)) return;
    const row = rows[coord.row];
    const col = columns[coord.col];
    if (!row || !col) return;
    draftSettledRef.current = false;
    dispatch({ type: "focus", cell: coord });
    dispatch({ type: "edit", text: getCell(row, col, coord).value });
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

  const virtualItems = virtual.getVirtualItems();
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
      onCopy={onCopy}
      onPaste={onPaste}
    >
      {showBar ? (
        <div className="pe-grid-bar">
          <span>{statusSummary ?? `${rows.length} rows`}</span>
          <span className="pe-grid-bar-hint">
            Enter / F2 / type to edit · Tab / Enter advance · Shift+Arrows range · Ctrl+C / Ctrl+V
            TSV
          </span>
          {refusalCount > 0 ? (
            <span className="pe-grid-bar-refusal" role="status">
              {refusalCount} refused
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        ref={scrollerRef}
        className="pe-grid-scroller"
        data-scroll=""
        onPointerDown={onPointerDown}
        onDoubleClick={onDoubleClick}
      >
        <div
          className="pe-grid-headrow"
          role="row"
          aria-rowindex={1}
          style={{ gridTemplateColumns: template, width: totalWidth, height: headerHeight }}
        >
          {columns.map((col, colIndex) => (
            <div
              key={col.key}
              role="columnheader"
              aria-colindex={colIndex + 1}
              className="pe-grid-headcell"
            >
              <span>{col.label}</span>
              {col.unit ? <span className="pe-grid-headcell-unit">{col.unit}</span> : null}
            </div>
          ))}
        </div>

        <div className="pe-grid-rows" style={{ height: virtual.getTotalSize(), width: totalWidth }}>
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
                style={{
                  gridTemplateColumns: template,
                  transform: `translateY(${item.start - headerHeight}px)`,
                  height: rowHeight,
                }}
              >
                {columns.map((col, colIndex) => {
                  const coord: GridCellCoord = { row: item.index, col: colIndex };
                  const cell = getCell(row, col, coord);
                  const isActive = sameCell(state.active, coord);
                  const isSelected = state.anchor !== null && inBounds(bounds, coord);
                  const editing =
                    state.draft !== null && sameCell(state.draft.cell, coord) ? state.draft : null;
                  const displayValue = col.format ? col.format(cell.value, row) : cell.value;
                  const driftText = cell.drift
                    ? (cell.drift.label ?? `Revit: ${cell.drift.revitValue}`)
                    : null;

                  return (
                    <div
                      key={col.key}
                      role="gridcell"
                      aria-colindex={colIndex + 1}
                      aria-selected={isSelected || isActive}
                      aria-label={
                        cell.drift
                          ? `${col.label}: ${displayValue} (Revit has ${cell.drift.revitValue})`
                          : undefined
                      }
                      tabIndex={sameCell(tabbableCell, coord) ? 0 : -1}
                      className="pe-grid-cell"
                      data-grid-cell={`${item.index}:${colIndex}`}
                      data-grid-kind={col.kind ?? "text"}
                      data-grid-active={isActive ? "" : undefined}
                      data-grid-selected={isSelected ? "" : undefined}
                      data-grid-edge={isSelected && bounds ? edgesOf(bounds, coord) : undefined}
                      data-grid-staged={cell.stagedBy}
                      data-grid-pending={cell.pending ? "" : undefined}
                      data-grid-drift={cell.drift ? cell.drift.revitValue : undefined}
                      data-grid-refused={cell.refused ? "" : undefined}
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
                          <input
                            className="pe-grid-cell-input"
                            aria-label={`${col.label} value`}
                            aria-invalid={editing.refused ? "true" : undefined}
                            data-grid-invalid={editing.refused ? "" : undefined}
                            value={editing.text}
                            autoFocus
                            onChange={(ev) => dispatch({ type: "draft", text: ev.target.value })}
                            onFocus={(ev) => {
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
                              if (!state.draft || draftSettledRef.current) return;
                              draftSettledRef.current = true;
                              commitSingle(state.draft.cell, ev.currentTarget.value);
                              dispatch({ type: "settle" });
                            }}
                          />
                          {editing.refused ? (
                            <span className="pe-grid-refusal-note" role="alert">
                              {editing.refused}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <span className="pe-grid-cell-value">{displayValue}</span>
                          {driftText !== null ? (
                            <span className="pe-grid-drift-badge">{driftText}</span>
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
      </div>

      {renderPreviewCard ? (
        <GridPreviewCard>{renderPreviewCard(activeSnapshot)}</GridPreviewCard>
      ) : null}
    </div>
  );
}
