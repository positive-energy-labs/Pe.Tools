/** Variant A's grid: the `sheet` primitive rendered with UI SDK's React adapter. */
import { useEffect, useMemo } from "react";
import { createParts, usePart, usePrimitive } from "@ui-sdk/react/primitive";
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
import { cellId, ROW_HEIGHT, sheet } from "./grid-primitive";

const Sheet = createParts(sheet, {
  scroller: "div",
  body: "div",
  row: "div",
  cell: "div",
  input: "input",
});
const TEMPLATE = COLUMNS.map((c) => `${c.width}px`).join(" ");
const WIDTH = COLUMNS.reduce((n, c) => n + c.width, 0);

export function UiSdkGrid({ rows }: { rows: Row[] }) {
  const s = useWorkState();
  const { setActive } = useReach();
  const options = useMemo(
    () => ({
      rowCount: rows.length,
      colCount: COLUMNS.length,
      rowKey: (row: number) => rows[row]!.id,
      read: (row: number, col: number) => rows[row]?.cells[col]?.work ?? "",
      commit: (row: number, col: number, text: string) => {
        const r = rows[row];
        if (!r) return false;
        void work.applyPatches(work.get().rev, [
          { rowId: r.id, col: COLUMNS[col]!.key, value: text.trim(), by: "human" },
        ]);
        return true;
      },
      commitMany: (start: { row: number; col: number }, block: string[][]) => {
        const patches: Patch[] = [];
        block.forEach((line, dr) =>
          line.forEach((value, dc) => {
            const r = rows[start.row + dr];
            const c = COLUMNS[start.col + dc];
            if (r && c) patches.push({ rowId: r.id, col: c.key, value: value.trim(), by: "human" });
          }),
        );
        void work.applyPatches(work.get().rev, patches);
      },
      onActiveChange: (row: number | null) =>
        setActive(row === null ? null : (rows[row]?.id ?? null)),
    }),
    [rows, setActive],
  );
  const handle = usePrimitive(sheet, options);
  if (import.meta.env.DEV) (globalThis as { __sheet?: unknown }).__sheet = handle;

  // A refusal from the host reopens the draft where it was typed, alarm beside it.
  useEffect(
    () =>
      work.onRefusal((refusal) => {
        const row = rows.findIndex((r) => r.id === refusal.rowId);
        const col = COLUMNS.findIndex((c) => c.key === refusal.col);
        if (row < 0 || col < 0) return;
        handle.api.grid.focus({ row, col }, { reason: "imperative" });
        requestAnimationFrame(() =>
          handle.api.edit.start(cellId(row, col), { reason: "imperative", text: refusal.text }),
        );
      }),
    [handle, rows],
  );

  const refusalCount = Object.keys(s.refusals).length;
  return usePart(
    handle,
    "root",
    {},
    {
      className: "spike-sheet",
      "aria-label": "Parameter grid (UI SDK)",
      children: ({ items, size, editing }) => (
        <>
          <div className="spike-sheet-bar">
            <span>
              <b>{rows.length}</b> of 350 elements
            </span>
            <span>
              Enter / F2 / type to edit · Tab ⇥ Enter ⏎ advance · Shift+Arrows range · ⌃C ⌃V TSV
            </span>
            {refusalCount ? <span className="spike-refusal">{refusalCount} refused</span> : null}
          </div>
          <Sheet.Scroller className="spike-scroller" data-scroller>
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
            <Sheet.Body className="spike-rows" style={{ height: size, width: WIDTH }}>
              {items.map((item) => {
                const row = rows[item.index];
                if (!row) return null;
                return (
                  <Sheet.Row
                    key={row.id}
                    index={item.index}
                    className="spike-row"
                    data-subject={row.id}
                    data-locked={row.locked ? "" : undefined}
                    style={{
                      gridTemplateColumns: TEMPLATE,
                      transform: `translateY(${item.start}px)`,
                      height: ROW_HEIGHT,
                    }}
                  >
                    {COLUMNS.map((c, col) => {
                      const cell = row.cells[col]!;
                      const id = cellId(item.index, col);
                      const key = cellKey(row.id, c.key);
                      const refusal = s.refusals[key];
                      return (
                        <Sheet.Cell
                          key={c.key}
                          id={id}
                          row={item.index}
                          col={col}
                          className="spike-cell"
                          data-kind={c.kind}
                          data-staged={cell.by ?? undefined}
                          data-pending={s.pending[key] ? "" : undefined}
                          data-drift={cell.driftedFrom !== null ? cell.revit : undefined}
                          data-refused={refusal ? "" : undefined}
                          title={
                            cell.driftedFrom !== null
                              ? `Revit has ${cell.revit}; Work holds ${cell.work}`
                              : undefined
                          }
                        >
                          {editing === id ? (
                            <>
                              <Sheet.Input
                                className="spike-cell-input"
                                aria-invalid={refusal ? "true" : undefined}
                              />
                              {refusal ? (
                                <span className="spike-refusal-note" role="alert">
                                  {refusal.reason}
                                </span>
                              ) : null}
                            </>
                          ) : (
                            formatCell(c, cell.work)
                          )}
                        </Sheet.Cell>
                      );
                    })}
                  </Sheet.Row>
                );
              })}
            </Sheet.Body>
          </Sheet.Scroller>
        </>
      ),
    },
    "div",
  );
}
