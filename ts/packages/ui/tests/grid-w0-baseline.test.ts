import { describe, expect, test } from "vite-plus/test";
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
  planFill,
  planGridReveal,
  planPaste,
  reduceGrid,
  resolveGridSelection,
  toTsv,
  type GridSize,
  type GridState,
} from "../src/grid/grid-core.ts";
import { gridRefusalOf } from "../src/grid/grid.tsx";

const size: GridSize = { rows: 5, cols: 4, pageSize: 3 };

const stepKey = (state: GridState, key: string, opts: { shift?: boolean; ctrl?: boolean } = {}) =>
  reduceGrid(state, {
    type: "key",
    key,
    shift: opts.shift ?? false,
    ctrl: opts.ctrl ?? false,
    size,
  });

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
  test("W0-7a: single-cell paste onto a multi-cell range fills every cell in bounds", () => {
    const planned = planPaste({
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

  test("W0-7b: paste onto a locked or read-only cell reports the locked cell rather than silently skipping it", () => {
    const planned = planPaste({
      bounds: { top: 0, left: 0, bottom: 1, right: 0 },
      matrix: fromTsv("450\n500"),
      size,
      isLocked: (coord) => coord.row === 1 && coord.col === 0,
    });
    expect(planned.locked).toEqual([{ row: 1, col: 0 }]);
    expect(planned.cells).toEqual([
      { coord: { row: 0, col: 0 }, value: "450" },
      { coord: { row: 1, col: 0 }, value: "500" },
    ]);
  });
});

describe("Wave 2 grid editing, undo, reveal, and selection restore", () => {
  test("planPaste clips multi-cell paste at grid edges and reports locked cells in single-cell fills", () => {
    const clipped = planPaste({
      bounds: { top: 4, left: 3, bottom: 4, right: 3 },
      matrix: fromTsv("1\t2\n3\t4"),
      size,
    });
    expect(clipped.cells).toEqual([{ coord: { row: 4, col: 3 }, value: "1" }]);
    expect(clipped.locked).toEqual([]);

    const filledWithLock = planPaste({
      bounds: { top: 0, left: 1, bottom: 1, right: 2 },
      matrix: fromTsv("450"),
      size,
      isLocked: (coord) => coord.row === 1 && coord.col === 2,
    });
    expect(filledWithLock.cells).toHaveLength(4);
    expect(filledWithLock.locked).toEqual([{ row: 1, col: 2 }]);
  });

  test("clearIntentOf distinguishes dropping a staged draft from clearing a Revit value", () => {
    expect(clearIntentOf(true, false)).toBe("drop-draft");
    expect(clearIntentOf(false, false)).toBe("clear");
    expect(clearIntentOf(true, true)).toBe("clear");
    expect(clearIntentOf(false, true)).toBe("clear");
  });

  test("canTriggerGridUndo fires only with a handler when not editing or in a text control", () => {
    expect(
      canTriggerGridUndo({
        hasHandler: true,
        editing: false,
        shiftKey: false,
        inTextControl: false,
      }),
    ).toBe(true);
    expect(
      canTriggerGridUndo({
        hasHandler: false,
        editing: false,
        shiftKey: false,
        inTextControl: false,
      }),
    ).toBe(false);
    expect(
      canTriggerGridUndo({
        hasHandler: true,
        editing: true,
        shiftKey: false,
        inTextControl: false,
      }),
    ).toBe(false);
    expect(
      canTriggerGridUndo({
        hasHandler: true,
        editing: false,
        shiftKey: true,
        inTextControl: false,
      }),
    ).toBe(false);
    expect(
      canTriggerGridUndo({
        hasHandler: true,
        editing: false,
        shiftKey: false,
        inTextControl: true,
      }),
    ).toBe(false);
  });

  test("resolveGridSelection restores exact (rowId, columnKey) across row reordering", () => {
    const rowIndexById = new Map([
      ["fan-3", 0],
      ["fan-1", 1],
      ["fan-2", 2],
    ]);
    const colIndexByKey = new Map([
      ["mark", 0],
      ["cfm", 1],
      ["esp", 2],
    ]);
    expect(
      resolveGridSelection({ rowId: "fan-2", columnKey: "cfm" }, rowIndexById, colIndexByKey),
    ).toEqual({ row: 2, col: 1 });
    expect(
      resolveGridSelection({ rowId: "missing", columnKey: "cfm" }, rowIndexById, colIndexByKey),
    ).toBeNull();
    expect(resolveGridSelection(null, rowIndexById, colIndexByKey)).toBeNull();
  });

  test("planGridReveal defaults to focus-free reveal and only claims focus when focus: true", () => {
    const rowIndexById = new Map([
      ["fan-1", 0],
      ["fan-2", 1],
    ]);
    const colIndexByKey = new Map([
      ["mark", 0],
      ["cfm", 1],
    ]);
    expect(planGridReveal({ rowId: "fan-2" }, rowIndexById, colIndexByKey, 1)).toEqual({
      row: 1,
      focus: false,
      focusCoord: null,
    });
    expect(
      planGridReveal(
        { rowId: "fan-2", columnKey: "cfm", focus: false },
        rowIndexById,
        colIndexByKey,
      ),
    ).toEqual({
      row: 1,
      col: 1,
      focus: false,
      focusCoord: null,
    });
    expect(planGridReveal({ rowId: "fan-2", focus: true }, rowIndexById, colIndexByKey, 1)).toEqual(
      {
        row: 1,
        focus: true,
        focusCoord: { row: 1, col: 1 },
      },
    );
    expect(
      planGridReveal({ rowId: "fan-2", columnKey: "missing" }, rowIndexById, colIndexByKey),
    ).toBeNull();
  });

  test("gridRefusalOf summarizes multiple refused locked cells", () => {
    const refused = gridRefusalOf([
      { rowId: "fan-2", columnKey: "cfm", text: "450", reason: "Grouped member is locked" },
      { rowId: "fan-3", columnKey: "cfm", text: "450", reason: "Grouped member is locked" },
    ]);
    expect(refused).toMatchObject({
      rowId: "fan-2",
      columnKey: "cfm",
      text: "450",
      reason: "Grouped member is locked · 1 more cell refused the same way",
    });
  });

  test("planPaste skipEmpty omits blank clipboard cells and planFill builds down/right matrices", () => {
    const skipped = planPaste({
      bounds: { top: 0, left: 0, bottom: 1, right: 1 },
      matrix: [
        ["10", ""],
        ["", "20"],
      ],
      size,
      skipEmpty: true,
    });
    expect(skipped.cells).toEqual([
      { coord: { row: 0, col: 0 }, value: "10" },
      { coord: { row: 1, col: 1 }, value: "20" },
    ]);

    const vals = (c: { row: number; col: number }) => `${c.row}:${c.col}`;
    expect(planFill({ top: 1, left: 0, bottom: 3, right: 1 }, "down", vals)).toEqual({
      target: { top: 2, left: 0, bottom: 3, right: 1 },
      matrix: [
        ["1:0", "1:1"],
        ["1:0", "1:1"],
      ],
    });
    expect(planFill({ top: 0, left: 1, bottom: 1, right: 3 }, "right", vals)).toEqual({
      target: { top: 0, left: 2, bottom: 1, right: 3 },
      matrix: [
        ["0:1", "0:1"],
        ["1:1", "1:1"],
      ],
    });
    expect(planFill({ top: 0, left: 0, bottom: 0, right: 0 }, "down", vals)).toBeNull();
    expect(planFill({ top: 2, left: 1, bottom: 2, right: 1 }, "down", vals)).toEqual({
      target: { top: 2, left: 1, bottom: 2, right: 1 },
      matrix: [["1:1"]],
    });
  });
});
