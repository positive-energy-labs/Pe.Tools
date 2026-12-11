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
  const uncomment = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks = (text: string) =>
    [...uncomment(text).matchAll(/([^{}]*)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
      sel: sel!.trim(),
      body: body!,
    }));
  const src = join(import.meta.dirname, "..", "src");
  const gridCss = readFileSync(join(src, "grid", "grid.css"), "utf8");
  const groundCss = readFileSync(join(src, "ground", "ground.css"), "utf8");

  it("leaves a cell's box-shadow and background-image to ground, so damage paints over the selection wash", () => {
    // Ground draws the alarm as inset box-shadow layers (ring, glow, fill) and selection as a
    // background-image wash; inset shadows paint above any background, so damage always shows.
    const ground = (sel: string) => blocks(groundCss).find((b) => b.sel === sel)?.body ?? "";
    expect(ground("[data-damage]")).toMatch(/box-shadow:\s*inset/);
    expect(
      ground(':is([aria-selected="true"], [aria-pressed="true"], [aria-current="page"])'),
    ).toMatch(/background-image:/);

    // No grid rule on the cell itself competes for those two properties.
    const cellRules = blocks(gridCss).filter(
      (b) => /\.pe-grid-cell\b/.test(b.sel) && !/::before|>\s*label/.test(b.sel),
    );
    expect(cellRules.length).toBeGreaterThan(0);
    for (const { sel, body } of cellRules)
      expect(body, sel).not.toMatch(/box-shadow|background(-image|-color)?\s*:/);

    // The range perimeter is a transparent ::before frame that takes no pointer and paints no fill.
    const frame = blocks(gridCss).find((b) => b.sel === ".pe-grid-cell[data-grid-edge]::before");
    expect(frame?.body).toMatch(/pointer-events:\s*none/);
    expect(frame?.body).not.toMatch(/background/);

    // Token discipline: no private colour mixes, colour/shadow/layer variables or literal colours.
    const text = uncomment(gridCss);
    expect(text).not.toMatch(/color-mix|--pe-grid-|#[0-9a-f]{3,8}\b|rgba?\(|z-index:\s*var/i);
    for (const { body } of blocks(gridCss).filter((b) => /box-shadow/.test(b.body)))
      expect(body).toMatch(/box-shadow:\s*var\(--shadow-[a-z]+\);/);
  });

  it("a selected range over drifted and Pea-staged cells, and a refused cell, keep every marker", () => {
    const rows = makeRows(5);
    rows[0] = {
      ...rows[0]!,
      values: {
        ...rows[0]!.values,
        c2: { value: "420", stagedBy: "pea", drift: { revitValue: "380" } },
      },
    };
    const props = {
      columns: COLS,
      rows,
      getRowId: (r: TestRow) => r.id,
      getCell: (r: TestRow, c: GridColumn<TestRow>) => r.values[c.key]!,
    };
    const { rerender } = render(<Grid {...props} />);

    const start = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]')!;
    fireEvent.pointerDown(start, { button: 0 });
    fireEvent.keyDown(start, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(start, { key: "ArrowDown", shiftKey: true });

    const drifted = document.querySelector<HTMLElement>('[data-grid-cell="0:2"]')!;
    expect(drifted.getAttribute("aria-selected")).toBe("true");
    expect(drifted.getAttribute("data-grid-edge")).toBe("top right");
    expect(drifted.hasAttribute("data-damage")).toBe(true);
    expect(drifted.getAttribute("data-tone")).toBe("pea");
    expect(drifted.hasAttribute("data-wash")).toBe(true);
    // Value and drift text are separate flex slots of the cell: nothing overlays the value.
    const [value, badge] = [...drifted.children];
    expect(value?.className).toBe("pe-grid-cell-value");
    expect(badge?.className).toBe("pe-grid-drift-badge");
    expect(badge?.getAttribute("data-tone")).toBe("alarm");
    expect(drifted.children).toHaveLength(2);

    // An undrifted selected neighbour wears the wash only.
    const plain = document.querySelector<HTMLElement>('[data-grid-cell="1:1"]')!;
    expect(plain.getAttribute("aria-selected")).toBe("true");
    expect(plain.hasAttribute("data-damage")).toBe(false);

    const refusal: GridRefusal = {
      id: 7,
      rowId: "row-1",
      columnKey: "c2",
      text: "-1",
      reason: "No",
    };
    rerender(<Grid {...props} refusal={refusal} />);
    const refused = document.querySelector<HTMLElement>('[data-grid-cell="1:2"]')!;
    expect(refused.getAttribute("aria-selected")).toBe("true");
    expect(refused.hasAttribute("data-damage")).toBe(true);
    expect(refused.hasAttribute("data-grid-refused")).toBe(true);
  });
});

describe("P38: the grid rides @pe/ui's single owners for keys, scroll, alarm and field frame", () => {
  const twoGrids = (onCommit: (edits: readonly GridCellEdit[]) => void) => {
    const rows = makeRows(40);
    const props = {
      columns: COLS,
      rows,
      getRowId: (r: TestRow) => r.id,
      getCell: (r: TestRow, c: GridColumn<TestRow>) => r.values[c.key]!,
      onCommit,
    };
    render(
      <>
        <Grid {...props} ariaLabel="A" />
        <Grid {...props} ariaLabel="B" />
      </>,
    );
    const a = screen.getByRole("grid", { name: "A" });
    const b = screen.getByRole("grid", { name: "B" });
    const active = (g: HTMLElement) =>
      g.querySelector("[data-grid-active]")?.getAttribute("data-grid-cell") ?? null;
    /** Press a key on grid A's active cell; true when the key went through (not consumed). */
    const press = (key: string, init: Record<string, unknown> = {}) =>
      fireEvent.keyDown(a.querySelector<HTMLElement>("[data-grid-active]")!, { key, ...init });
    return { a, b, active, press };
  };

  it("moves, grows and collapses through the key door, scoped to its own grid", () => {
    const { a, b, active, press } = twoGrids(() => {});
    fireEvent.pointerDown(a.querySelector<HTMLElement>('[data-grid-cell="0:1"]')!, { button: 0 });

    const walk: [string, Record<string, unknown>, string][] = [
      ["ArrowDown", {}, "1:1"],
      ["ArrowRight", {}, "1:2"],
      ["ArrowLeft", {}, "1:1"],
      ["ArrowUp", {}, "0:1"],
      ["End", {}, "0:3"],
      ["Home", {}, "0:0"],
      ["PageDown", {}, "16:0"],
      ["PageUp", {}, "0:0"],
      ["End", { ctrlKey: true }, "39:3"],
      ["Home", { ctrlKey: true }, "0:0"],
      ["Tab", {}, "0:1"],
      ["Tab", { shiftKey: true }, "0:0"],
    ];
    for (const [key, init, to] of walk) {
      expect(press(key, init), key).toBe(false); // consumed
      expect(active(a), `${key} ${JSON.stringify(init)}`).toBe(to);
    }
    // Shift+Tab at the first column changes nothing, so it leaves the grid (no focus trap).
    expect(press("Tab", { shiftKey: true })).toBe(true);

    // Shift+Arrow grows the range; Escape collapses it, then goes through to the page.
    press("ArrowRight", { shiftKey: true });
    press("ArrowDown", { shiftKey: true });
    expect(a.querySelectorAll("[data-grid-edge]")).toHaveLength(4);
    expect(press("Escape")).toBe(false);
    expect(a.querySelectorAll("[data-grid-edge]")).toHaveLength(0);
    expect(press("Escape")).toBe(true);

    // Mod+A selects every rendered cell; Mod+C and Mod+V stay with the native clipboard events.
    expect(press("a", { ctrlKey: true })).toBe(false);
    expect(a.querySelector('[data-grid-cell="0:3"]')?.getAttribute("aria-selected")).toBe("true");
    expect(press("c", { ctrlKey: true })).toBe(true);
    expect(press("v", { ctrlKey: true })).toBe(true);

    // Nothing reached the sibling grid.
    expect(active(b)).toBeNull();
    expect(b.querySelector("[data-grid-edge]")).toBeNull();
  });

  it("opens the draft by F2, Enter or a printable key (IME-guarded) and clears by Delete or Backspace", () => {
    const batches: (readonly GridCellEdit[])[] = [];
    const { a, active, press } = twoGrids((edits) => batches.push(edits));
    const cell = a.querySelector<HTMLElement>('[data-grid-cell="2:1"]')!;
    fireEvent.pointerDown(cell, { button: 0 });

    // A composing keystroke (or the IME's Process key) never opens a draft.
    press("z", { isComposing: true });
    press("Process", { keyCode: 229 });
    expect(screen.queryByRole("textbox")).toBeNull();

    // F2 opens; structural keys inside the editor do not move the grid; Escape cancels.
    expect(press("F2")).toBe(false);
    const editor = screen.getByRole("textbox", { name: "Zone value" });
    expect(fireEvent.keyDown(editor, { key: "ArrowDown" })).toBe(true);
    fireEvent.keyDown(editor, { key: "Home", ctrlKey: true });
    expect(active(a)).toBe("2:1");
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();

    // Enter opens on an editable cell; on the read-only Mark column it moves down instead.
    press("Enter");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Zone value" }), { key: "Escape" });
    press("Home");
    press("Enter");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(active(a)).toBe("3:0");

    // A printable key seeds the draft with itself.
    press("ArrowRight");
    press("q");
    expect((screen.getByRole("textbox", { name: "Zone value" }) as HTMLInputElement).value).toBe(
      "q",
    );
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });

    expect(press("Delete")).toBe(false);
    expect(press("Backspace")).toBe(false);
    expect(batches).toEqual([
      [{ rowId: "row-3", columnKey: "c1", coord: { row: 3, col: 1 }, value: "" }],
      [{ rowId: "row-3", columnKey: "c1", coord: { row: 3, col: 1 }, value: "" }],
    ]);
  });

  it("renders its viewport through list's Scroll, and its body virtualizes against that owner", () => {
    const rows = makeRows(350);
    render(
      <Grid
        columns={COLS}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        ariaLabel="Owned"
      />,
    );
    const grid = screen.getByRole("grid", { name: "Owned" });
    const scrollers = grid.querySelectorAll<HTMLElement>("[data-scroll]");
    expect(scrollers).toHaveLength(1);
    const scroller = scrollers[0]!;
    // `Scroll`'s own face: the container and the grid's sizing class.
    expect(scroller.classList).toContain("@container/scroll");
    expect(scroller.classList).toContain("pe-grid-scroller");

    const rendered = () =>
      [...grid.querySelectorAll(".pe-grid-row")].map((r) =>
        Number(r.getAttribute("aria-rowindex")),
      );
    expect(Math.min(...rendered())).toBe(2);

    // The body has no ref to the scroller: it gets it from `useOwner()`. Scrolling the owner
    // re-windows the rows, which only happens if the virtualizer is attached to it.
    Object.defineProperty(scroller, "scrollTop", { configurable: true, value: 200 * 24 });
    fireEvent.scroll(scroller);
    const after = rendered();
    expect(Math.min(...after)).toBeGreaterThan(150);
    expect(after).toContain(202);
    expect(after.length).toBeLessThan(60);
  });

  it("edits in write's framed field and commits the raw text to its (rowId, columnKey)", () => {
    const rows = makeRows(5);
    const batches: (readonly GridCellEdit[])[] = [];
    render(
      <Grid
        columns={COLS}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={(r, c) => r.values[c.key]!}
        onCommit={(edits) => {
          batches.push(edits);
        }}
      />,
    );
    const cell = document.querySelector<HTMLElement>('[data-grid-cell="2:3"]')!;
    fireEvent.pointerDown(cell, { button: 0 });
    fireEvent.keyDown(cell, { key: "F2" });

    const input = screen.getByRole("textbox", { name: "Size value" }) as HTMLInputElement;
    const frame = input.closest("label");
    expect(frame?.hasAttribute("data-control")).toBe(true);
    expect(frame?.parentElement).toBe(cell);
    expect(frame?.hasAttribute("data-damage")).toBe(false);

    // A press inside the frame is the editor's own: it does not refocus or move the cell.
    fireEvent.pointerDown(input, { button: 0 });
    expect(screen.getByRole("textbox", { name: "Size value" })).toBe(input);

    fireEvent.change(input, { target: { value: '  24"x12"  ' } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(batches).toEqual([
      [{ rowId: "row-2", columnKey: "c3", coord: { row: 2, col: 3 }, value: '  24"x12"  ' }],
    ]);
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
