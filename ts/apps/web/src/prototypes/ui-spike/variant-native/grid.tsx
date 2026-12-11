/** Variant B's grid: `@tanstack/react-virtual` rows, the clean-room core for every rule. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  type KeyboardEvent,
  type PointerEvent,
  type ClipboardEvent,
} from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import {
  cellKey,
  COLUMNS,
  formatCell,
  useWorkState,
  work,
  type Patch,
  type Row,
} from "../shared-work";
import { useReach } from "../shell";
import {
  afterCommit,
  boundsOf,
  edgesOf,
  fromTsv,
  inBounds,
  initial,
  isPrintable,
  reduce,
  same,
  toTsv,
  type Cell,
} from "./grid-core";

const HEADER = 28;
const ROW = 26;
const TEMPLATE = COLUMNS.map((c) => `${c.width}px`).join(" ");
const WIDTH = COLUMNS.reduce((n, c) => n + c.width, 0);

export function NativeGrid({ rows }: { rows: Row[] }) {
  const s = useWorkState();
  const { setActive } = useReach();
  const [g, dispatch] = useReducer(reduce, initial);
  const size = { rows: rows.length, cols: COLUMNS.length, pageSize: 16 };
  const scroller = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const bounds = boundsOf(g);
  const activeRow = g.active?.row ?? null;

  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW,
    overscan: 6,
    scrollMargin: HEADER,
    getItemKey: (i) => rows[i]!.id,
    // The focused row stays rendered wherever the scroller is, so focus never drops to the page.
    rangeExtractor: useCallback(
      (range: Range) => {
        const base = defaultRangeExtractor(range);
        return activeRow !== null && !base.includes(activeRow) ? [...base, activeRow] : base;
      },
      [activeRow],
    ),
  });

  const commit = (cell: Cell, text: string) => {
    const row = rows[cell.row];
    if (!row) return;
    void work.applyPatches(work.get().rev, [
      { rowId: row.id, col: COLUMNS[cell.col]!.key, value: text.trim(), by: "human" },
    ]);
  };
  const commitBlock = (start: Cell, block: string[][]) => {
    const patches: Patch[] = [];
    block.forEach((line, dr) =>
      line.forEach((value, dc) => {
        const row = rows[start.row + dr];
        const col = COLUMNS[start.col + dc];
        if (row && col)
          patches.push({ rowId: row.id, col: col.key, value: value.trim(), by: "human" });
      }),
    );
    void work.applyPatches(work.get().rev, patches);
  };

  // Focus follows the active cell once it renders; a move to an unrendered row scrolls first.
  // A closing editor unmounts the focused input (focus falls to body), so that case always returns focus.
  const hadDraft = useRef(false);
  useLayoutEffect(() => {
    const closing = hadDraft.current && !g.draft;
    hadDraft.current = g.draft !== null;
    if (!g.active || g.draft) return;
    const within = closing || root.current?.contains(document.activeElement);
    virtual.scrollToIndex(g.active.row);
    const el = root.current?.querySelector<HTMLElement>(
      `[data-cell="${g.active.row}:${g.active.col}"]`,
    );
    if (within && el && document.activeElement !== el) el.focus({ preventScroll: true });
  }, [g.active, g.draft, virtual]);
  useEffect(
    () => setActive(activeRow === null ? null : (rows[activeRow]?.id ?? null)),
    [activeRow, rows, setActive],
  );
  useEffect(() => {
    if (g.active && g.active.row >= rows.length)
      dispatch({ type: "focus", cell: { row: rows.length - 1, col: g.active.col } });
  }, [rows.length, g.active]);
  // A refusal from the host reopens the draft where it was typed, with the reason beside it.
  useEffect(
    () =>
      work.onRefusal((refusal) => {
        const row = rows.findIndex((r) => r.id === refusal.rowId);
        const col = COLUMNS.findIndex((c) => c.key === refusal.col);
        if (row < 0 || col < 0) return;
        dispatch({ type: "focus", cell: { row, col } });
        dispatch({ type: "edit", text: refusal.text, refused: refusal.reason });
      }),
    [rows],
  );

  const onCellKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (g.draft || !g.active) return;
    if (e.key === "Enter" || e.key === "F2")
      return (
        e.preventDefault(),
        dispatch({ type: "edit", text: rows[g.active.row]!.cells[g.active.col]!.work })
      );
    if (isPrintable(e) && e.key !== " ")
      return (e.preventDefault(), dispatch({ type: "edit", text: e.key }));
    if ((e.key === "Delete" || e.key === "Backspace") && bounds) {
      e.preventDefault();
      return commitBlock(
        { row: bounds.top, col: bounds.left },
        Array.from({ length: bounds.bottom - bounds.top + 1 }, () =>
          Array(bounds.right - bounds.left + 1).fill(""),
        ),
      );
    }
    if (
      e.key === "Tab" ||
      (e.ctrlKey && e.key !== " " && e.key !== "a" && e.key !== "Home" && e.key !== "End")
    )
      return;
    const next = reduce(g, {
      type: "key",
      key: e.key,
      shift: e.shiftKey,
      ctrl: e.ctrlKey || e.metaKey,
      size,
    });
    if (next === g) return;
    e.preventDefault();
    const far = e.shiftKey ? next.extent : next.active;
    if (far) virtual.scrollToIndex(far.row);
    dispatch({ type: "key", key: e.key, shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey, size });
  };
  const onInputKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!g.draft) return;
    if (e.key === "Escape") {
      // The editor swallows Escape so a popover around the grid stays open.
      e.preventDefault();
      e.stopPropagation();
      dispatch({ type: "settle" });
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      commit(g.draft.cell, e.currentTarget.value);
      dispatch({ type: "settle" });
      dispatch({ type: "focus", cell: afterCommit(g.draft.cell, e.key, e.shiftKey, size) });
    }
  };
  const paintFrom = (e: PointerEvent<HTMLDivElement>) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>("[data-cell]");
    if (!target) return;
    const [row, col] = target.dataset.cell!.split(":").map(Number) as [number, number];
    dispatch({ type: "focus", cell: { row, col }, shift: e.shiftKey });
    target.focus({ preventScroll: true });
    const move = (ev: globalThis.PointerEvent) => {
      const under = document
        .elementFromPoint(ev.clientX, ev.clientY)
        ?.closest<HTMLElement>("[data-cell]");
      if (!under) return;
      const [r, c] = under.dataset.cell!.split(":").map(Number) as [number, number];
      dispatch({ type: "paint", cell: { row: r, col: c } });
    };
    const stop = () => (
      removeEventListener("pointermove", move),
      removeEventListener("pointerup", stop)
    );
    addEventListener("pointermove", move);
    addEventListener("pointerup", stop);
  };
  const onCopy = (e: ClipboardEvent) => {
    if (g.draft || !bounds) return;
    const text = toTsv(bounds, (c) => rows[c.row]?.cells[c.col]?.work ?? "");
    e.preventDefault();
    e.clipboardData.setData("text/plain", text);
    (globalThis as { __spikeCopy?: string }).__spikeCopy = text;
  };
  const onPaste = (e: ClipboardEvent) => {
    if (g.draft || !bounds) return;
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    e.preventDefault();
    commitBlock({ row: bounds.top, col: bounds.left }, fromTsv(text));
  };

  const items = virtual.getVirtualItems();
  const refusalCount = Object.keys(s.refusals).length;
  const firstTab = g.active ?? { row: 0, col: 0 };
  return (
    <div
      ref={root}
      role="grid"
      aria-label="Parameter grid (native)"
      aria-multiselectable="true"
      aria-rowcount={rows.length + 1}
      className="spike-sheet"
      data-grid="native"
      onCopy={onCopy}
      onPaste={onPaste}
    >
      <div className="spike-sheet-bar">
        <span>
          <b>{rows.length}</b> of 350 elements
        </span>
        <span>
          Enter / F2 / type to edit · Tab ⇥ Enter ⏎ advance · Shift+Arrows range · ⌃C ⌃V TSV
        </span>
        {refusalCount ? <span className="spike-refusal">{refusalCount} refused</span> : null}
      </div>
      <div
        ref={scroller}
        className="spike-scroller"
        data-scroller
        onPointerDown={paintFrom}
        onDoubleClick={(e) => {
          const target = (e.target as HTMLElement).closest<HTMLElement>("[data-cell]");
          if (target && g.active)
            dispatch({ type: "edit", text: rows[g.active.row]!.cells[g.active.col]!.work });
        }}
      >
        <div
          className="spike-headrow"
          role="row"
          style={{ gridTemplateColumns: TEMPLATE, width: WIDTH }}
        >
          {COLUMNS.map((c) => (
            <div key={c.key} role="columnheader">
              {c.label}
              {c.unit ? <span>{c.unit}</span> : null}
            </div>
          ))}
        </div>
        <div className="spike-rows" style={{ height: virtual.getTotalSize(), width: WIDTH }}>
          {items.map((item) => {
            const row = rows[item.index]!;
            return (
              <div
                key={row.id}
                role="row"
                aria-rowindex={item.index + 2}
                className="spike-row"
                data-subject={row.id}
                data-locked={row.locked ? "" : undefined}
                style={{
                  gridTemplateColumns: TEMPLATE,
                  transform: `translateY(${item.start - HEADER}px)`,
                  height: ROW,
                }}
              >
                {COLUMNS.map((c, col) => {
                  const cell = row.cells[col]!;
                  const here = { row: item.index, col };
                  const key = cellKey(row.id, c.key);
                  const active = same(g.active, here);
                  const selected = !!g.anchor && inBounds(bounds, here);
                  const editing = g.draft && same(g.draft.cell, here) ? g.draft : null;
                  return (
                    <div
                      key={c.key}
                      role="gridcell"
                      aria-colindex={col + 1}
                      aria-selected={selected || active}
                      tabIndex={same(firstTab, here) ? 0 : -1}
                      data-cell={`${item.index}:${col}`}
                      className="spike-cell"
                      data-kind={c.kind}
                      data-active={active ? "" : undefined}
                      data-selected={selected ? "" : undefined}
                      data-range-edge={selected && bounds ? edgesOf(bounds, here) : undefined}
                      data-staged={cell.by ?? undefined}
                      data-pending={s.pending[key] ? "" : undefined}
                      data-drift={cell.driftedFrom !== null ? cell.revit : undefined}
                      data-refused={s.refusals[key] ? "" : undefined}
                      title={
                        cell.driftedFrom !== null
                          ? `Revit has ${cell.revit}; Work holds ${cell.work}`
                          : undefined
                      }
                      onKeyDown={onCellKey}
                    >
                      {editing ? (
                        <>
                          <input
                            className="spike-cell-input"
                            aria-label="Cell value"
                            aria-invalid={editing.refused ? "true" : undefined}
                            defaultValue={editing.text}
                            autoFocus
                            onFocus={(e) =>
                              editing.text.length <= 1
                                ? e.currentTarget.setSelectionRange(1, 1)
                                : e.currentTarget.select()
                            }
                            onKeyDown={onInputKey}
                            onBlur={(e) => {
                              if (!g.draft) return;
                              commit(g.draft.cell, e.currentTarget.value);
                              dispatch({ type: "settle" });
                            }}
                          />
                          {editing.refused ? (
                            <span className="spike-refusal-note" role="alert">
                              {editing.refused}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        formatCell(c, cell.work)
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
