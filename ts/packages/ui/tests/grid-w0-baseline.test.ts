import { describe, expect, test } from "vite-plus/test";
import * as gridCore from "../src/grid/grid-core.ts";
import {
  afterCommit,
  boundsOf,
  clampCell,
  edgesOf,
  fromTsv,
  inBounds,
  initialGridState,
  reduceGrid,
  toTsv,
  type GridBounds,
  type GridCellCoord,
  type GridSize,
  type GridState,
} from "../src/grid/grid-core.ts";

const size: GridSize = { rows: 5, cols: 4, pageSize: 3 };

const stepKey = (state: GridState, key: string, opts: { shift?: boolean; ctrl?: boolean } = {}) =>
  reduceGrid(state, {
    type: "key",
    key,
    shift: opts.shift ?? false,
    ctrl: opts.ctrl ?? false,
    size,
  });

type PastePlanCell = {
  readonly coord: GridCellCoord;
  readonly value: string;
};

type PlanPaste = (args: {
  readonly bounds: GridBounds;
  readonly matrix: readonly (readonly string[])[];
  readonly size: GridSize;
  readonly isLocked?: (coord: GridCellCoord) => boolean;
}) => {
  readonly cells: readonly PastePlanCell[];
  readonly locked: readonly GridCellCoord[];
};

describe("grid-core baseline navigation and range bounds", () => {
  test("arrow keys move active cell and clamp at grid boundaries", () => {
    let state = reduceGrid(initialGridState, { type: "focus", cell: { row: 0, col: 0 } });
    state = stepKey(state, "ArrowUp");
    expect(state.active).toEqual({ row: 0, col: 0 });
    state = stepKey(state, "ArrowLeft");
    expect(state.active).toEqual({ row: 0, col: 0 });

    state = stepKey(state, "ArrowRight");
    state = stepKey(state, "ArrowDown");
    expect(state.active).toEqual({ row: 1, col: 1 });

    state = stepKey(state, "End", { ctrl: true });
    expect(state.active).toEqual({ row: 4, col: 3 });
    state = stepKey(state, "ArrowDown");
    expect(state.active).toEqual({ row: 4, col: 3 });

    state = stepKey(state, "Home", { ctrl: true });
    expect(state.active).toEqual({ row: 0, col: 0 });
  });

  test("shift-arrow extends range bounds and Escape collapses selection", () => {
    let state = reduceGrid(initialGridState, { type: "focus", cell: { row: 1, col: 1 } });
    state = stepKey(state, "ArrowDown", { shift: true });
    state = stepKey(state, "ArrowRight", { shift: true });

    const bounds = boundsOf(state);
    expect(bounds).toEqual({ top: 1, left: 1, bottom: 2, right: 2 });
    expect(inBounds(bounds, { row: 1, col: 2 })).toBe(true);
    expect(inBounds(bounds, { row: 0, col: 1 })).toBe(false);
    expect(edgesOf(bounds!, { row: 1, col: 1 })).toBe("top left");
    expect(edgesOf(bounds!, { row: 2, col: 2 })).toBe("bottom right");

    state = stepKey(state, "Escape");
    expect(state.anchor).toBeNull();
    expect(state.extent).toBeNull();
    expect(boundsOf(state)).toEqual({ top: 1, left: 1, bottom: 1, right: 1 });
  });

  test("Ctrl+A, Shift+Space, Ctrl+Space, PageDown, Tab, and afterCommit compute exact bounds", () => {
    let state = reduceGrid(initialGridState, { type: "focus", cell: { row: 2, col: 1 } });
    state = stepKey(state, " ", { shift: true });
    expect(boundsOf(state)).toEqual({ top: 2, left: 0, bottom: 2, right: 3 });

    state = reduceGrid(initialGridState, { type: "focus", cell: { row: 2, col: 1 } });
    state = stepKey(state, " ", { ctrl: true });
    expect(boundsOf(state)).toEqual({ top: 0, left: 1, bottom: 4, right: 1 });

    state = stepKey(state, "a", { ctrl: true });
    expect(boundsOf(state)).toEqual({ top: 0, left: 0, bottom: 4, right: 3 });

    state = stepKey(state, "Tab");
    expect(state.active).toEqual({ row: 2, col: 2 });
    expect(state.anchor).toBeNull();

    state = stepKey(state, "PageDown");
    expect(state.active).toEqual({ row: 4, col: 2 });

    expect(afterCommit({ row: 1, col: 1 }, "Enter", false, size)).toEqual({ row: 2, col: 1 });
    expect(afterCommit({ row: 0, col: 1 }, "Enter", true, size)).toEqual({ row: 0, col: 1 });
    expect(afterCommit({ row: 1, col: 3 }, "Tab", false, size)).toEqual({ row: 1, col: 3 });
    expect(clampCell({ row: -5, col: 99 }, size)).toEqual({ row: 0, col: 3 });
  });

  test("toTsv and fromTsv round-trip plain and quoted cells", () => {
    const table = [
      ["450", 'Fan "A"'],
      ["500\tCFM", "line1\nline2"],
    ];
    const tsv = toTsv(
      { top: 0, left: 0, bottom: 1, right: 1 },
      ({ row, col }) => table[row]![col]!,
    );
    expect(fromTsv(tsv)).toEqual(table);
  });
});

describe("Wave 0 grid paste witnesses", () => {
  test.fails("W0-7a: single-cell paste onto a multi-cell range fills every cell in bounds", () => {
    const planPaste = (gridCore as Record<string, unknown>).planPaste as PlanPaste | undefined;
    expect(planPaste).toBeTypeOf("function");
    const planned = planPaste!({
      bounds: { top: 0, left: 1, bottom: 2, right: 2 },
      matrix: fromTsv("450"),
      size,
    });
    expect(planned.locked).toEqual([]);
    expect(planned.cells).toEqual([
      { coord: { row: 0, col: 1 }, value: "450" },
      { coord: { row: 0, col: 2 }, value: "450" },
      { coord: { row: 1, col: 1 }, value: "450" },
      { coord: { row: 1, col: 2 }, value: "450" },
      { coord: { row: 2, col: 1 }, value: "450" },
      { coord: { row: 2, col: 2 }, value: "450" },
    ]);
  });

  test.fails("W0-7b: paste onto a locked or read-only cell reports the locked cell rather than silently skipping it", () => {
    const planPaste = (gridCore as Record<string, unknown>).planPaste as PlanPaste | undefined;
    expect(planPaste).toBeTypeOf("function");
    const planned = planPaste!({
      bounds: { top: 0, left: 0, bottom: 1, right: 0 },
      matrix: fromTsv("450\n500"),
      size,
      isLocked: (coord) => coord.row === 1 && coord.col === 0,
    });
    expect(planned.locked).toEqual([{ row: 1, col: 0 }]);
  });
});
