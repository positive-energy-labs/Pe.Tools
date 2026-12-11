import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  afterCommit,
  boundsOf,
  clampCell,
  edgesOf,
  inBounds,
  initialGridState,
  isPrintableKey,
  reduceGrid,
  type GridSize,
  type GridState,
} from "../src/grid/grid-core.ts";
import {
  Grid,
  fromTsv,
  toTsv,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "../src/grid/index.tsx";

let origClientWidth: PropertyDescriptor | undefined;
let origClientHeight: PropertyDescriptor | undefined;

beforeEach(() => {
  // jsdom has no layout engine: @tanstack/virtual-core reads clientWidth/clientHeight for the viewport.
  origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 1200,
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 420,
  });
  HTMLElement.prototype.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
  if (origClientHeight) {
    Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeight);
  }
});

/* ---------------------------------------------------------------- Fixtures */

interface TestRow {
  readonly id: string;
  readonly locked?: boolean;
  readonly values: Record<string, GridCellData>;
}

const COLS_12: readonly GridColumn<TestRow>[] = Array.from({ length: 12 }, (_, idx) => ({
  key: `c${idx}`,
  label: idx === 0 ? "Mark" : `Param ${idx}`,
  width: idx === 0 ? 110 : 96,
  unit: idx >= 2 ? "CFM" : undefined,
  kind: idx >= 2 ? "number" : "text",
  editable: idx !== 0,
}));

function makeRows(count: number): TestRow[] {
  return Array.from({ length: count }, (_, r) => {
    const values: Record<string, GridCellData> = {};
    for (let c = 0; c < COLS_12.length; c++) {
      const key = COLS_12[c]!.key;
      values[key] = {
        value: c === 0 ? `AHU-${r + 1}` : c >= 2 ? String((r + 1) * 100 + c) : `Zone ${r + 1}`,
      };
    }
    return { id: `row-${r}`, values };
  });
}

function createClipboardEvent(type: "copy" | "paste", initialText = "") {
  const store = new Map<string, string>();
  if (initialText) store.set("text/plain", initialText);
  const event = new Event(type, { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData: (mime: string) => store.get(mime) ?? "",
      setData: (mime: string, data: string) => {
        store.set(mime, data);
      },
    },
  });
  return { event, getText: () => store.get("text/plain") ?? "" };
}

/* ---------------------------------------------------------- Pure core tests */

describe("grid-core reducer & TSV codec", () => {
  const size: GridSize = { rows: 350, cols: 12, pageSize: 16 };

  it("navigates with arrows, Home/End, Ctrl+Home/End, PageUp/PageDown, and Tab/Shift+Tab", () => {
    let s: GridState = reduceGrid(initialGridState, { type: "focus", cell: { row: 2, col: 3 } });
    expect(s.active).toEqual({ row: 2, col: 3 });

    s = reduceGrid(s, { type: "key", key: "ArrowDown", shift: false, ctrl: false, size });
    expect(s.active).toEqual({ row: 3, col: 3 });

    s = reduceGrid(s, { type: "key", key: "ArrowRight", shift: false, ctrl: false, size });
    expect(s.active).toEqual({ row: 3, col: 4 });

    s = reduceGrid(s, { type: "key", key: "Tab", shift: false, ctrl: false, size });
    expect(s.active).toEqual({ row: 3, col: 5 });

    s = reduceGrid(s, { type: "key", key: "Tab", shift: true, ctrl: false, size });
    expect(s.active).toEqual({ row: 3, col: 4 });

    s = reduceGrid(s, { type: "key", key: "Home", shift: false, ctrl: false, size });
    expect(s.active).toEqual({ row: 3, col: 0 });

    // Shift+Tab at column 0 is a no-op so focus can exit the grid without trapping keyboard users.
    const same = reduceGrid(s, { type: "key", key: "Tab", shift: true, ctrl: false, size });
    expect(same).toBe(s);

    s = reduceGrid(s, { type: "key", key: "End", shift: false, ctrl: true, size });
    expect(s.active).toEqual({ row: 349, col: 11 });

    s = reduceGrid(s, { type: "key", key: "PageUp", shift: false, ctrl: false, size });
    expect(s.active).toEqual({ row: 333, col: 11 });

    s = reduceGrid(s, { type: "key", key: "Home", shift: false, ctrl: true, size });
    expect(s.active).toEqual({ row: 0, col: 0 });
  });

  it("grows 2D rectangular ranges with Shift+Arrow, Shift+Space, Ctrl+Space, Ctrl+A, paint, and collapses on Escape", () => {
    let s = reduceGrid(initialGridState, { type: "focus", cell: { row: 1, col: 1 } });
    s = reduceGrid(s, { type: "key", key: "ArrowDown", shift: true, ctrl: false, size });
    s = reduceGrid(s, { type: "key", key: "ArrowRight", shift: true, ctrl: false, size });

    const b = boundsOf(s);
    expect(b).toEqual({ top: 1, left: 1, bottom: 2, right: 2 });
    expect(inBounds(b, { row: 1, col: 2 })).toBe(true);
    expect(inBounds(b, { row: 0, col: 1 })).toBe(false);
    expect(edgesOf(b!, { row: 1, col: 1 })).toBe("top left");
    expect(edgesOf(b!, { row: 2, col: 2 })).toBe("bottom right");

    // Shift+Space selects entire rows in current bounds.
    const rowSel = reduceGrid(s, { type: "key", key: " ", shift: true, ctrl: false, size });
    expect(boundsOf(rowSel)).toEqual({ top: 1, left: 0, bottom: 2, right: 11 });

    // Ctrl+Space selects entire columns in current bounds.
    const colSel = reduceGrid(s, { type: "key", key: " ", shift: false, ctrl: true, size });
    expect(boundsOf(colSel)).toEqual({ top: 0, left: 1, bottom: 349, right: 2 });

    // Ctrl+A selects all cells.
    const allSel = reduceGrid(s, { type: "key", key: "a", shift: false, ctrl: true, size });
    expect(boundsOf(allSel)).toEqual({ top: 0, left: 0, bottom: 349, right: 11 });

    // Pointer paint extends to arbitrary far corner.
    const painted = reduceGrid(s, { type: "paint", cell: { row: 4, col: 5 } });
    expect(boundsOf(painted)).toEqual({ top: 1, left: 1, bottom: 4, right: 5 });

    // Escape collapses range back to active cell.
    const collapsed = reduceGrid(painted, {
      type: "key",
      key: "Escape",
      shift: false,
      ctrl: false,
      size,
    });
    expect(collapsed.anchor).toBeNull();
    expect(collapsed.extent).toBeNull();
    expect(collapsed.active).toEqual({ row: 1, col: 1 });
  });

  it("manages inline draft lifecycle and clears refusal reason on edit", () => {
    let s = reduceGrid(initialGridState, { type: "focus", cell: { row: 0, col: 2 } });
    s = reduceGrid(s, {
      type: "edit",
      text: "-5",
      refused: "Must be non-negative",
      rowId: "row-0",
      columnKey: "c2",
    });
    expect(s.draft).toEqual({
      cell: { row: 0, col: 2 },
      rowId: "row-0",
      columnKey: "c2",
      text: "-5",
      refused: "Must be non-negative",
    });

    s = reduceGrid(s, { type: "draft", text: "50" });
    expect(s.draft).toEqual({
      cell: { row: 0, col: 2 },
      rowId: "row-0",
      columnKey: "c2",
      text: "50",
      refused: undefined,
    });

    s = reduceGrid(s, { type: "settle" });
    expect(s.draft).toBeNull();
  });

  it("clamps coordinates and computes afterCommit destinations", () => {
    expect(clampCell({ row: -3, col: 99 }, size)).toEqual({ row: 0, col: 11 });
    expect(clampCell({ row: 999, col: -2 }, size)).toEqual({ row: 349, col: 0 });
    expect(clampCell({ row: size.rows, col: size.cols }, size)).toEqual({ row: 349, col: 11 });
    expect(afterCommit({ row: 5, col: 2 }, "Enter", false, size)).toEqual({ row: 6, col: 2 });
    expect(afterCommit({ row: 5, col: 2 }, "Enter", true, size)).toEqual({ row: 4, col: 2 });
    expect(afterCommit({ row: 5, col: 2 }, "Tab", false, size)).toEqual({ row: 5, col: 3 });
    expect(afterCommit({ row: 5, col: 2 }, "Tab", true, size)).toEqual({ row: 5, col: 1 });
    expect(isPrintableKey({ key: "a", ctrlKey: false, metaKey: false, altKey: false })).toBe(true);
    expect(isPrintableKey({ key: "c", ctrlKey: true, metaKey: false, altKey: false })).toBe(false);
  });

  it("clamps End, PageDown, and Shift+ArrowDown/Shift+ArrowRight at the last row and column", () => {
    const lastRow = size.rows - 1;
    const lastCol = size.cols - 1;

    // End moves to the last column of the current row and stays clamped there.
    let s = reduceGrid(initialGridState, { type: "focus", cell: { row: lastRow - 2, col: 2 } });
    s = reduceGrid(s, { type: "key", key: "End", shift: false, ctrl: false, size });
    expect(s.active).toEqual({ row: lastRow - 2, col: lastCol });

    // PageDown near the bottom clamps on size.rows - 1 rather than overflowing to size.rows.
    s = reduceGrid(s, { type: "key", key: "PageDown", shift: false, ctrl: false, size });
    expect(s.active).toEqual({ row: lastRow, col: lastCol });
    expect(reduceGrid(s, { type: "key", key: "PageDown", shift: false, ctrl: false, size })).toBe(
      s,
    );

    // End at the bottom-right corner remains on (lastRow, lastCol).
    expect(reduceGrid(s, { type: "key", key: "End", shift: false, ctrl: false, size })).toBe(s);

    // Shift+ArrowDown and Shift+ArrowRight at the bottom-right corner stay clamped on (lastRow, lastCol).
    s = reduceGrid(s, { type: "key", key: "ArrowDown", shift: true, ctrl: false, size });
    expect(s.extent).toEqual({ row: lastRow, col: lastCol });
    expect(boundsOf(s)).toEqual({ top: lastRow, left: lastCol, bottom: lastRow, right: lastCol });

    s = reduceGrid(s, { type: "key", key: "ArrowRight", shift: true, ctrl: false, size });
    expect(s.extent).toEqual({ row: lastRow, col: lastCol });
    expect(boundsOf(s)).toEqual({ top: lastRow, left: lastCol, bottom: lastRow, right: lastCol });
  });

  it("round-trips TSV with tabs, quotes, embedded newlines, and CRLF", () => {
    const table = [
      ["plain", 'say "hi"'],
      ["has\ttab", "line1\nline2"],
    ];
    const encoded = toTsv({ top: 0, left: 0, bottom: 1, right: 1 }, (c) => table[c.row]![c.col]!);
    expect(fromTsv(encoded)).toEqual(table);
    expect(fromTsv("100\t200\r\n300\t400")).toEqual([
      ["100", "200"],
      ["300", "400"],
    ]);
    expect(fromTsv("")).toEqual([]);
  });
});

/* ----------------------------------------------------- Component tests */

describe("@pe/ui/grid component", () => {
  it("virtualizes a 350x12 dataset and renders only a bounded slice of DOM rows", () => {
    const rows = makeRows(350);
    render(
      <Grid
        columns={COLS_12}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        ariaLabel="Equipment parameters"
      />,
    );

    const grid = screen.getByRole("grid", { name: "Equipment parameters" });
    expect(grid.getAttribute("aria-rowcount")).toBe("351");
    expect(grid.getAttribute("aria-colcount")).toBe("12");

    // 1 header row + virtualized data rows (far fewer than 350).
    const renderedRows = grid.querySelectorAll(".pe-grid-row");
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(60);
  });

  it("supports typed-character direct edit, Enter commit+advance, and Escape cancel without leaking", () => {
    const rows = makeRows(20);
    const committed: GridCellEdit[] = [];
    const outerKeyDown = vi.fn();

    render(
      <div onKeyDown={outerKeyDown}>
        <Grid
          columns={COLS_12}
          rows={rows}
          getRowId={(r) => r.id}
          getCell={(r, c) => r.values[c.key]!}
          onCommit={(edits) => {
            committed.push(...edits);
          }}
        />
      </div>,
    );

    const cell = document.querySelector<HTMLElement>('[data-grid-cell="0:2"]')!;
    fireEvent.pointerDown(cell, { button: 0 });
    expect(cell.hasAttribute("data-grid-active")).toBe(true);

    // Typed printable character immediately opens inline draft seeded with that character.
    fireEvent.keyDown(cell, { key: "7" });
    const input = screen.getByRole("textbox", { name: "Param 2 value" }) as HTMLInputElement;
    expect(input.value).toBe("7");

    fireEvent.change(input, { target: { value: "750" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(committed).toEqual([
      {
        rowId: "row-0",
        columnKey: "c2",
        coord: { row: 0, col: 2 },
        value: "750",
      },
    ]);
    // Focus advances down to row 1, col 2.
    expect(document.querySelector('[data-grid-cell="1:2"]')?.hasAttribute("data-grid-active")).toBe(
      true,
    );

    // Open draft on row 1 col 2 and cancel with Escape: no commit and Escape does not bubble out.
    const nextCell = document.querySelector<HTMLElement>('[data-grid-cell="1:2"]')!;
    fireEvent.keyDown(nextCell, { key: "9" });
    const secondInput = screen.getByRole("textbox", { name: "Param 2 value" });
    outerKeyDown.mockClear();
    fireEvent.keyDown(secondInput, { key: "Escape" });

    expect(committed).toHaveLength(1);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(outerKeyDown).not.toHaveBeenCalled();
  });

  it("preserves leading and trailing spaces verbatim on inline Enter commit and TSV paste", () => {
    const rows = makeRows(5);
    rows[1]!.values.c1 = { value: "  note  " };
    const batches: (readonly GridCellEdit[])[] = [];

    render(
      <Grid
        columns={COLS_12}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        onCommit={(edits) => {
          batches.push(edits);
        }}
      />,
    );

    // Inline Enter commit preserves leading/trailing spaces verbatim.
    const cell0 = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]')!;
    fireEvent.pointerDown(cell0, { button: 0 });
    fireEvent.keyDown(cell0, { key: "Enter" });
    const input0 = screen.getByRole("textbox", { name: "Param 1 value" }) as HTMLInputElement;
    fireEvent.change(input0, { target: { value: "  note  " } });
    fireEvent.keyDown(input0, { key: "Enter" });

    expect(batches).toEqual([
      [{ rowId: "row-0", columnKey: "c1", coord: { row: 0, col: 1 }, value: "  note  " }],
    ]);

    // Committing an unchanged value with leading/trailing spaces is still a no-op.
    const cell1 = document.querySelector<HTMLElement>('[data-grid-cell="1:1"]')!;
    fireEvent.pointerDown(cell1, { button: 0 });
    fireEvent.keyDown(cell1, { key: "Enter" });
    const input1 = screen.getByRole("textbox", { name: "Param 1 value" }) as HTMLInputElement;
    expect(input1.value).toBe("  note  ");
    fireEvent.keyDown(input1, { key: "Enter" });
    expect(batches).toHaveLength(1);

    // TSV paste commit preserves leading/trailing spaces verbatim.
    const grid = screen.getByRole("grid");
    const cell2 = document.querySelector<HTMLElement>('[data-grid-cell="2:1"]')!;
    fireEvent.pointerDown(cell2, { button: 0 });
    const paste = createClipboardEvent("paste", "  note  \t  42  ");
    fireEvent(grid, paste.event);

    expect(batches[1]).toEqual([
      { rowId: "row-2", columnKey: "c1", coord: { row: 2, col: 1 }, value: "  note  " },
      { rowId: "row-2", columnKey: "c2", coord: { row: 2, col: 2 }, value: "  42  " },
    ]);
  });

  it("supports Shift+Arrow 2x2 range selection and Ctrl+C / Ctrl+V TSV batch paste", () => {
    const rows = makeRows(20);
    const batches: (readonly GridCellEdit[])[] = [];

    render(
      <Grid
        columns={COLS_12}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        onCommit={(edits) => {
          batches.push(edits);
        }}
      />,
    );

    const grid = screen.getByRole("grid");
    const startCell = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]')!;
    fireEvent.pointerDown(startCell, { button: 0 });
    fireEvent.keyDown(startCell, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(startCell, { key: "ArrowRight", shiftKey: true });

    expect(document.querySelector('[data-grid-cell="0:1"]')?.getAttribute("data-grid-edge")).toBe(
      "top left",
    );
    expect(document.querySelector('[data-grid-cell="0:2"]')?.getAttribute("data-grid-edge")).toBe(
      "top right",
    );
    expect(document.querySelector('[data-grid-cell="1:1"]')?.getAttribute("data-grid-edge")).toBe(
      "bottom left",
    );
    expect(document.querySelector('[data-grid-cell="1:2"]')?.getAttribute("data-grid-edge")).toBe(
      "bottom right",
    );

    // Copy 2x2 selection as TSV.
    const copy = createClipboardEvent("copy");
    fireEvent(grid, copy.event);
    expect(copy.getText()).toBe("Zone 1\t102\nZone 2\t202");

    // Move to row 2, col 1 and paste a 2x2 TSV block.
    const targetCell = document.querySelector<HTMLElement>('[data-grid-cell="2:1"]')!;
    fireEvent.pointerDown(targetCell, { button: 0 });
    const paste = createClipboardEvent("paste", "North\t900\nSouth\t950");
    fireEvent(grid, paste.event);

    expect(batches).toEqual([
      [
        { rowId: "row-2", columnKey: "c1", coord: { row: 2, col: 1 }, value: "North" },
        { rowId: "row-2", columnKey: "c2", coord: { row: 2, col: 2 }, value: "900" },
        { rowId: "row-3", columnKey: "c1", coord: { row: 3, col: 1 }, value: "South" },
        { rowId: "row-3", columnKey: "c2", coord: { row: 3, col: 2 }, value: "950" },
      ],
    ]);

    // Delete on a selected 1x2 range clears those cells via onCommit.
    fireEvent.keyDown(targetCell, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(targetCell, { key: "Delete" });
    expect(batches[1]).toEqual([
      { rowId: "row-2", columnKey: "c1", coord: { row: 2, col: 1 }, value: "" },
      { rowId: "row-2", columnKey: "c2", coord: { row: 2, col: 2 }, value: "" },
    ]);
  });

  it("skips locked rows and read-only columns during edit and TSV paste", () => {
    const rows = makeRows(5);
    rows[1] = { ...rows[1]!, locked: true };
    const commits: GridCellEdit[] = [];

    render(
      <Grid
        columns={COLS_12}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        isRowLocked={(r) => Boolean(r.locked)}
        onCommit={(edits) => {
          commits.push(...edits);
        }}
      />,
    );

    const grid = screen.getByRole("grid");
    // Column 0 ("Mark") is read-only: typing does not open draft.
    const readOnlyCell = document.querySelector<HTMLElement>('[data-grid-cell="0:0"]')!;
    fireEvent.pointerDown(readOnlyCell, { button: 0 });
    fireEvent.keyDown(readOnlyCell, { key: "x" });
    expect(screen.queryByRole("textbox")).toBeNull();

    // Row 1 is locked: pasting a 2x2 block starting at (0, 0) only commits (0, 1).
    const paste = createClipboardEvent("paste", "SkipCol0\tKeepRow0Col1\nSkipLocked0\tSkipLocked1");
    fireEvent(grid, paste.event);
    expect(commits).toEqual([
      { rowId: "row-0", columnKey: "c1", coord: { row: 0, col: 1 }, value: "KeepRow0Col1" },
    ]);
  });

  it("reopens draft with Host refusal reason and renders drift and Pea staging", () => {
    const rows = makeRows(10);
    rows[0]!.values.c2 = {
      value: "420",
      stagedBy: "pea",
      drift: { revitValue: "380" },
    };
    rows[0]!.values.c3 = {
      value: "510",
      stagedBy: "human",
      pending: true,
    };

    const refusal: GridRefusal = {
      id: 1,
      rowId: "row-1",
      columnKey: "c2",
      text: "-40",
      reason: "Flow must be positive",
    };

    const { rerender } = render(
      <Grid
        columns={COLS_12}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        refusal={null}
      />,
    );

    // Drift cell renders value and drift badge as separate flex siblings (no overlapping ::after).
    // Pea's stage wears ground's pea tone; drift wears ground's damage (the one alarm).
    const driftCell = document.querySelector<HTMLElement>('[data-grid-cell="0:2"]')!;
    expect(driftCell.getAttribute("data-staged")).toBe("pea");
    expect(driftCell.getAttribute("data-tone")).toBe("pea");
    expect(driftCell.hasAttribute("data-damage")).toBe(true);
    expect(driftCell.getAttribute("data-grid-drift")).toBe("380");
    const valueSpan = driftCell.querySelector(".pe-grid-cell-value");
    const driftBadge = driftCell.querySelector(".pe-grid-drift-badge");
    expect(valueSpan?.textContent).toBe("420");
    expect(driftBadge?.textContent).toBe("Revit: 380");
    expect(valueSpan?.parentElement).toBe(driftCell);
    expect(driftBadge?.parentElement).toBe(driftCell);

    // Pending human-staged cell attributes.
    const pendingCell = document.querySelector<HTMLElement>('[data-grid-cell="0:3"]')!;
    expect(pendingCell.getAttribute("data-staged")).toBe("human");
    expect(pendingCell.hasAttribute("data-tone")).toBe(false);
    expect(pendingCell.hasAttribute("data-damage")).toBe(false);
    expect(pendingCell.hasAttribute("data-grid-pending")).toBe(true);

    // The one refusal input is absent, so no cell is marked refused yet.
    expect(document.querySelector("[data-grid-refused]")).toBeNull();
    expect(document.querySelector('[data-grid-cell="1:2"]')?.hasAttribute("data-damage")).toBe(
      false,
    );

    // Async Host refusal focuses cell (1, 2) and reopens draft with alert message.
    rerender(
      <Grid
        columns={COLS_12}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        refusal={refusal}
      />,
    );

    const input = screen.getByRole("textbox", { name: "Param 2 value" }) as HTMLInputElement;
    expect(input.value).toBe("-40");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("Flow must be positive");
    const refusedCell = document.querySelector('[data-grid-cell="1:2"]');
    expect(refusedCell?.hasAttribute("data-grid-refused")).toBe(true);
    expect(refusedCell?.hasAttribute("data-damage")).toBe(true);
    // The reopened draft's frame is write's field, damaged while its text stands refused.
    expect(input.closest("[data-control]")?.hasAttribute("data-damage")).toBe(true);
  });

  it("preserves zero @ui-sdk/* imports in src/grid/** and keeps demo chrome out of the package", () => {
    const gridDir = join(import.meta.dirname, "..", "src", "grid");
    const files = readdirSync(gridDir);
    for (const file of files) {
      const content = readFileSync(join(gridDir, file), "utf8");
      expect(content, `${file} must not import @ui-sdk/*`).not.toMatch(/@ui-sdk\/(core|react)/);
    }

    // grid.css has no ::after drift overlay, no status-bar/preview-card chrome, and only ground type sizes.
    const css = readFileSync(join(gridDir, "grid.css"), "utf8");
    expect(css).not.toContain("[data-drift]::after");
    expect(css).not.toMatch(/\.pe-grid-(bar|card)/);
    expect(css).not.toMatch(/font-size:\s*\d+px/);
  });

  it("virtualizes columns under a pinned row head, names bands, and marks a located cell", () => {
    const wide: readonly GridColumn<TestRow>[] = Array.from({ length: 400 }, (_, idx) => ({
      key: `c${idx}`,
      label: `Col ${idx}`,
      width: 100,
      pinned: idx === 0,
      head: idx === 1 ? <em>first</em> : undefined,
    }));
    const rows: TestRow[] = Array.from({ length: 30 }, (_, r) => ({ id: `row-${r}`, values: {} }));
    render(
      <Grid
        columns={wide}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(_, c, at) => ({
          value: `${at.row}/${c.key}`,
          hint: c.key === "c1" ? "why" : undefined,
        })}
        bands={[{ key: "b", from: 1, to: 3, node: "Band" }]}
        landed={{ rowId: "row-2", columnKey: "c399" }}
      />,
    );
    const grid = screen.getByRole("grid");
    expect(grid.getAttribute("aria-colcount")).toBe("400");

    // Far fewer than 400 cells per row are mounted; the pinned head and the located column stay.
    const first = grid.querySelector(".pe-grid-row")!;
    expect(first.querySelectorAll("[role=gridcell]").length).toBeLessThan(40);
    const pinned = document.querySelector<HTMLElement>('[data-grid-cell="0:0"]')!;
    expect(pinned.hasAttribute("data-grid-pinned")).toBe(true);
    expect(pinned.getAttribute("data-ground")).toBe("recess");
    expect(pinned.style.left).toBe("0px");
    expect(document.querySelector('[data-grid-cell="0:200"]')).toBeNull();

    // The band spans its columns over a two-row head; the pinned head spans both rows.
    const band = grid.querySelector<HTMLElement>(".pe-grid-band")!;
    expect([band.textContent, band.style.gridColumn]).toEqual(["Band", "2 / 5"]);
    expect(screen.getByRole("columnheader", { name: "Col 1" }).innerHTML).toBe("<em>first</em>");
    expect(screen.getByRole("columnheader", { name: "Col 0" }).style.gridRow).toBe("1 / 3");
    expect(document.querySelector('[data-grid-cell="0:1"]')?.getAttribute("data-hint")).toBe("why");

    // The located cell takes the cursor and DOM focus, and wears the landing mark.
    const located = document.querySelector<HTMLElement>('[data-grid-cell="2:399"]')!;
    expect(located.hasAttribute("data-grid-landed")).toBe(true);
    expect(located.hasAttribute("data-grid-active")).toBe(true);
    expect(document.activeElement).toBe(located);
  });

  it("edits a choice cell through its picker and commits the picked text", () => {
    const committed: GridCellEdit[] = [];
    const rows: TestRow[] = [{ id: "row-0", values: {} }];
    render(
      <Grid
        columns={[{ key: "c0", label: "Mode", width: 120 }]}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={() => ({
          value: "Off",
          pick: (choose) => <button onClick={() => choose("On")}>pick On</button>,
        })}
        onCommit={(edits) => void committed.push(...edits)}
      />,
    );
    const cell = document.querySelector<HTMLElement>('[data-grid-cell="0:0"]')!;
    fireEvent.pointerDown(cell, { button: 0 });
    fireEvent.doubleClick(cell);
    // The editor is the picker: the input only anchors it, and a blur into the picker commits nothing.
    const input = screen.getByRole("textbox", { name: "Mode value" }) as HTMLInputElement;
    expect(input.readOnly).toBe(true);
    fireEvent.blur(input);
    expect(committed).toEqual([]);
    fireEvent.click(screen.getByText("pick On"));
    expect(committed).toMatchObject([{ rowId: "row-0", columnKey: "c0", value: "On" }]);
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
