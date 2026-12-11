import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  boundsOf,
  edgesOf,
  initialGridState,
  reduceGrid,
  type GridSize,
} from "../src/grid/grid-core.ts";
import {
  Grid,
  fromTsv,
  toTsv,
  type GridActiveCell,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "../src/grid/index.tsx";

let origClientWidth: PropertyDescriptor | undefined;
let origClientHeight: PropertyDescriptor | undefined;

beforeEach(() => {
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

interface TestRow {
  readonly id: string;
  readonly values: Record<string, GridCellData>;
}

const COLS: readonly GridColumn<TestRow>[] = [
  { key: "c0", label: "Mark", width: 110, kind: "text", editable: false },
  { key: "c1", label: "Zone", width: 100, kind: "text", editable: true },
  { key: "c2", label: "Flow", width: 96, unit: "CFM", kind: "number", editable: true },
  { key: "c3", label: "Size", width: 96, kind: "text", editable: true },
];

function makeRows(count: number): TestRow[] {
  return Array.from({ length: count }, (_, r) => ({
    id: `row-${r}`,
    values: {
      c0: { value: `AHU-${r + 1}` },
      c1: { value: `Zone ${r + 1}` },
      c2: { value: String((r + 1) * 100 + 2) },
      c3: { value: `${12 + r}"x12"` },
    },
  }));
}

describe("P35: row identity integrity on reorder and row removal during edit", () => {
  it("commits to the original rowId when rows reorder while a draft is open", () => {
    const rows = makeRows(5);
    const committed: GridCellEdit[] = [];

    const { rerender } = render(
      <Grid
        columns={COLS}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        onCommit={(edits) => {
          committed.push(...edits);
        }}
      />,
    );

    // Focus row-1 / c2 (index 1, col 2) and start editing.
    const cell = document.querySelector<HTMLElement>('[data-grid-cell="1:2"]')!;
    fireEvent.pointerDown(cell, { button: 0 });
    fireEvent.keyDown(cell, { key: "9" });

    const input = screen.getByRole("textbox", { name: "Flow value" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "999" } });

    // Move row-1 to the end of rows while draft is open (row-2 now occupies index 1).
    const reordered = [rows[0]!, rows[2]!, rows[3]!, rows[4]!, rows[1]!];
    rerender(
      <Grid
        columns={COLS}
        rows={reordered}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        onCommit={(edits) => {
          committed.push(...edits);
        }}
      />,
    );

    const movedInput = screen.getByRole("textbox", { name: "Flow value" }) as HTMLInputElement;
    expect(movedInput.value).toBe("999");
    expect(movedInput.closest("[data-subject]")?.getAttribute("data-subject")).toBe("row-1");

    fireEvent.keyDown(movedInput, { key: "Enter" });

    expect(committed).toEqual([
      {
        rowId: "row-1",
        columnKey: "c2",
        coord: { row: 4, col: 2 },
        value: "999",
      },
    ]);
  });

  it("drops the draft cleanly without committing and shows a visible notice when the editing row disappears", () => {
    const rows = makeRows(5);
    const committed: GridCellEdit[] = [];

    const { rerender } = render(
      <Grid
        columns={COLS}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        onCommit={(edits) => {
          committed.push(...edits);
        }}
      />,
    );

    // Start editing row-1 / c2.
    const cell = document.querySelector<HTMLElement>('[data-grid-cell="1:2"]')!;
    fireEvent.pointerDown(cell, { button: 0 });
    fireEvent.keyDown(cell, { key: "5" });
    const input = screen.getByRole("textbox", { name: "Flow value" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "555" } });

    // Re-render without row-1.
    const withoutRow1 = rows.filter((r) => r.id !== "row-1");
    rerender(
      <Grid
        columns={COLS}
        rows={withoutRow1}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        onCommit={(edits) => {
          committed.push(...edits);
        }}
      />,
    );

    // Draft must be dropped (no textbox), and pressing Enter must not commit to another row.
    expect(screen.queryByRole("textbox")).toBeNull();
    const activeCell = document.querySelector<HTMLElement>("[data-grid-active]");
    if (activeCell) {
      fireEvent.keyDown(activeCell, { key: "Enter" });
    }
    expect(committed).toEqual([]);

    const notice = document.querySelector<HTMLElement>("[data-grid-notice]");
    expect(notice).not.toBeNull();
    expect(notice?.getAttribute("role")).toBe("status");
    expect(notice?.textContent?.toLowerCase()).toContain("removed");
  });
});

describe("P36: incoming refusal does not clobber an unrelated active draft", () => {
  it("preserves the active draft on row-0 when a refusal arrives for row-1, then surfaces refusal after settle", () => {
    const rows = makeRows(5);
    const committed: GridCellEdit[] = [];

    const { rerender } = render(
      <Grid
        columns={COLS}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        refusal={null}
        onCommit={(edits) => {
          committed.push(...edits);
        }}
      />,
    );

    // Open draft on row-0 / c2.
    const cell0 = document.querySelector<HTMLElement>('[data-grid-cell="0:2"]')!;
    fireEvent.pointerDown(cell0, { button: 0 });
    fireEvent.keyDown(cell0, { key: "8" });
    const input = screen.getByRole("textbox", { name: "Flow value" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "888" } });

    // Async refusal arrives for row-1 / c2 while row-0 / c2 is still being edited.
    const refusal: GridRefusal = {
      id: 42,
      rowId: "row-1",
      columnKey: "c2",
      text: "-10",
      reason: "Must be positive",
    };
    rerender(
      <Grid
        columns={COLS}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        refusal={refusal}
        onCommit={(edits) => {
          committed.push(...edits);
        }}
      />,
    );

    // row-0 draft is untouched!
    const stillOpen = screen.getByRole("textbox", { name: "Flow value" }) as HTMLInputElement;
    expect(stillOpen.value).toBe("888");
    expect(stillOpen.closest("[data-subject]")?.getAttribute("data-subject")).toBe("row-0");

    // row-1 / c2 visibly marks refused state from props even while row-0 is editing.
    const refusedCell = document.querySelector<HTMLElement>('[data-grid-cell="1:2"]')!;
    expect(refusedCell.hasAttribute("data-grid-refused")).toBe(true);

    // Commit row-0 / c2 -> commits row-0, then deferred refusal opens row-1 / c2.
    fireEvent.keyDown(stillOpen, { key: "Enter" });
    expect(committed).toEqual([
      { rowId: "row-0", columnKey: "c2", coord: { row: 0, col: 2 }, value: "888" },
    ]);

    const reopened = screen.getByRole("textbox", { name: "Flow value" }) as HTMLInputElement;
    expect(reopened.value).toBe("-10");
    expect(reopened.closest("[data-subject]")?.getAttribute("data-subject")).toBe("row-1");
    expect(screen.getByRole("alert").textContent).toBe("Must be positive");
  });
});

describe("P38 & P40: IME composition guard, no-op commits, blur-commit, and inline getCell stability", () => {
  it("ignores Enter during IME composition and commits once composition ends", () => {
    const rows = makeRows(4);
    const committed: GridCellEdit[] = [];

    render(
      <Grid
        columns={COLS}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        onCommit={(edits) => {
          committed.push(...edits);
        }}
      />,
    );

    const cell = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]')!;
    fireEvent.pointerDown(cell, { button: 0 });
    fireEvent.keyDown(cell, { key: "Enter" });
    const input = screen.getByRole("textbox", { name: "Zone value" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "東京" } });

    // Enter while IME composing must not commit or close the draft.
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(committed).toEqual([]);
    expect(screen.getByRole("textbox", { name: "Zone value" })).toBe(input);

    // Normal Enter after composition commits.
    fireEvent.keyDown(input, { key: "Enter", isComposing: false });
    expect(committed).toEqual([
      { rowId: "row-0", columnKey: "c1", coord: { row: 0, col: 1 }, value: "東京" },
    ]);
  });

  it("does not fire onCommit when Enter or blur settles an unchanged draft, and commits on blur when changed", () => {
    const rows = makeRows(4);
    const committed: GridCellEdit[] = [];

    render(
      <Grid
        columns={COLS}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        onCommit={(edits) => {
          committed.push(...edits);
        }}
      />,
    );

    // Enter -> Enter without changing value: no commit, advances focus.
    const cell0 = document.querySelector<HTMLElement>('[data-grid-cell="0:2"]')!;
    fireEvent.pointerDown(cell0, { button: 0 });
    fireEvent.keyDown(cell0, { key: "Enter" });
    const input0 = screen.getByRole("textbox", { name: "Flow value" }) as HTMLInputElement;
    expect(input0.value).toBe("102");
    fireEvent.keyDown(input0, { key: "Enter" });
    expect(committed).toEqual([]);
    expect(screen.queryByRole("textbox")).toBeNull();

    // Blur without changing value: no commit.
    const cell1 = document.querySelector<HTMLElement>('[data-grid-cell="1:2"]')!;
    fireEvent.keyDown(cell1, { key: "F2" });
    const input1 = screen.getByRole("textbox", { name: "Flow value" }) as HTMLInputElement;
    fireEvent.blur(input1);
    expect(committed).toEqual([]);
    expect(screen.queryByRole("textbox")).toBeNull();

    // Blur after changing value: commits!
    fireEvent.keyDown(cell1, { key: "F2" });
    const input2 = screen.getByRole("textbox", { name: "Flow value" }) as HTMLInputElement;
    fireEvent.change(input2, { target: { value: "250" } });
    fireEvent.blur(input2);
    expect(committed).toEqual([
      { rowId: "row-1", columnKey: "c2", coord: { row: 1, col: 2 }, value: "250" },
    ]);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("does not loop onActiveCellChange when inline getCell and callback update parent state", () => {
    const rows = makeRows(4);
    const calls: (string | null)[] = [];

    function Harness() {
      const [selected, setSelected] = useState<GridActiveCell<TestRow> | null>(null);
      return (
        <div>
          <span data-testid="selected">{selected?.rowId ?? "none"}</span>
          <Grid
            columns={COLS}
            rows={rows}
            getRowId={(r) => r.id}
            getCell={(r, c) => ({ ...r.values[c.key]! })}
            onActiveCellChange={(active) => {
              calls.push(active?.rowId ?? null);
              setSelected(active);
            }}
          />
        </div>
      );
    }

    render(<Harness />);
    expect(calls).toEqual([null]);

    const cell = document.querySelector<HTMLElement>('[data-grid-cell="1:2"]')!;
    fireEvent.pointerDown(cell, { button: 0 });
    expect(screen.getByTestId("selected").textContent).toBe("row-1");
    expect(calls).toEqual([null, "row-1"]);
  });
});

describe("P39: selected cells preserve drift, refused, and Pea-staged alarm indicators", () => {
  it("layers selection wash and composes box-shadows without clobbering drift or refused rings", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "grid", "grid.css"), "utf8");
    // Selection uses a layered background-image wash rather than overwriting semantic background-color.
    expect(css).toMatch(/\.pe-grid-cell\[data-grid-selected\]\s*\{[^}]*background-image:/s);
    expect(css).not.toMatch(/\.pe-grid-cell\[data-grid-selected\]\s*\{[^}]*background-color:/s);
    // Drift, refused, and selection edges compose via box-shadow custom properties.
    expect(css).toContain("--pe-grid-shadow-drift");
    expect(css).toContain("--pe-grid-shadow-refused");
    expect(css).toContain("--pe-grid-shadow-edge-top");
    expect(css).toContain("--pe-grid-shadow-edge-left");
  });
});

describe("P33 extended: fromTsv inch marks and range growth up/left", () => {
  it("parses unquoted MEP inch marks verbatim while still supporting quoted TSV fields", () => {
    expect(fromTsv('12"\t24"x12"')).toEqual([['12"', '24"x12"']]);
    expect(fromTsv('6" dia\t18"x12" duct\r\n12"\t24"')).toEqual([
      ['6" dia', '18"x12" duct'],
      ['12"', '24"'],
    ]);
    expect(fromTsv('""\t12"')).toEqual([["", '12"']]);

    // Round-trip through toTsv -> fromTsv preserves inch marks.
    const table = [
      ['12"', '24"x12"'],
      ['36"x18"', 'say "ok"'],
    ];
    const encoded = toTsv({ top: 0, left: 0, bottom: 1, right: 1 }, (c) => table[c.row]![c.col]!);
    expect(fromTsv(encoded)).toEqual(table);
  });

  it("grows rectangular range up and left with Shift+ArrowUp and Shift+ArrowLeft", () => {
    const size: GridSize = { rows: 10, cols: 6, pageSize: 5 };
    let s = reduceGrid(initialGridState, { type: "focus", cell: { row: 3, col: 3 } });
    s = reduceGrid(s, { type: "key", key: "ArrowUp", shift: true, ctrl: false, size });
    s = reduceGrid(s, { type: "key", key: "ArrowLeft", shift: true, ctrl: false, size });

    const b = boundsOf(s);
    expect(b).toEqual({ top: 2, left: 2, bottom: 3, right: 3 });
    expect(edgesOf(b!, { row: 2, col: 2 })).toBe("top left");
    expect(edgesOf(b!, { row: 3, col: 3 })).toBe("bottom right");
  });
});
