/**
 * list/ jsdom falsifiers 1–9 (src/list/SPEC.md "Falsifiers", as amended by COHESION.md).
 * jsdom 28.1.0 has no `showPopover`, no `toggle` event, no `ResizeObserver` and no `Element.scrollTo`, and
 * never matches `:focus-visible` after a user-event Tab (probed 2026-12-09). Menu/palette checks and the
 * first-keyboard-focus cursor belong to the browser drive; nothing here mocks them into passing.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  List,
  queryCodec,
  Table,
  useCollection,
  type Collection,
  type CollectionInput,
} from "../src/list/index.tsx";

type Item = { id: string; name: string; kind: string; level: string; note?: boolean };
const KINDS = ["duct", "pipe", "fan"];
const make = (n: number, prefix = "Row") =>
  Array.from({ length: n }, (_, i) => ({
    id: `r${i}`,
    name: `${prefix} ${i}`,
    kind: KINDS[i % 3]!,
    level: i % 3 === 2 ? "L2" : "L1",
  }));
const nodesOf = (items: Item[]) => items.map((item) => ({ key: item.id, item }));
const NODES = nodesOf(make(40));
const text = (i: Item) => i.name;
const FIELDS = [
  { id: "kind", label: "Kind", of: (i: Item) => i.kind },
  { id: "level", label: "Level", of: (i: Item) => i.level },
];
const COLUMNS = [
  { field: "kind", cell: (i: Item) => i.kind, lock: true as const },
  { field: "level", cell: (i: Item) => i.level },
];

let of!: Collection<Item>;
type HarnessProps = Partial<CollectionInput<Item>> & {
  table?: boolean;
  search?: boolean;
  onCellMenu?: (a: Element, i: Item, f: string) => void;
};
function Harness({ table, search, onCellMenu, ...input }: HarnessProps) {
  of = useCollection<Item>({ nodes: NODES, text, fields: FIELDS, onPick: () => {}, ...input });
  return table ? (
    <Table of={of} label="Things" columns={COLUMNS} onCellMenu={onCellMenu} />
  ) : (
    <List of={of} label="Things" row={(i) => ({ title: i.name })} search={search} />
  );
}

/** Records each scroll write as the distance it would move the scroller. */
const scrollTo = vi.fn(function (this: Element, to: ScrollToOptions) {
  moves.push((to.top ?? this.scrollTop) - this.scrollTop);
});
const moves: number[] = [];
let rowHeight = 24;
beforeEach(() => {
  scrollTo.mockClear();
  moves.length = 0;
  rowHeight = 24;
  Object.defineProperty(Element.prototype, "scrollTo", { configurable: true, value: scrollTo });
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-scroll") ? 240 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute("role") === "row" ? rowHeight : 0;
    },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** `focus()` calls made by src/list, not by Testing Library acting as the user. */
function ourFocusCalls() {
  const calls: unknown[] = [];
  const original = Reflect.get(HTMLElement.prototype, "focus") as (o?: FocusOptions) => void;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
    this: HTMLElement,
    opts?: FocusOptions,
  ) {
    if (!new Error().stack?.includes("@testing-library")) calls.push(opts);
    original.call(this, opts);
  });
  return calls;
}
const box = () => screen.getByRole<HTMLInputElement>("combobox");
const rows = () => screen.getByRole("listbox", { name: "Things" });
const pills = () => of.query.pills.map((p) => `${p.field}=${p.value}`);

describe("list falsifiers", () => {
  it("1: Escape order is completion, words, last pill, rows; Backspace reopens and removes the last pill", async () => {
    const user = userEvent.setup();
    const focus = ourFocusCalls();
    render(<Harness search />);
    await user.click(box()); // a click into the empty box opens the field menu
    expect(box().getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{Enter}{Enter}"); // field Kind, then its first value
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}{Enter}"); // ↓ opens, then Level and its first value
    expect(pills()).toEqual(["kind=duct", "level=L1"]);
    await user.type(box(), "row");
    expect(box().getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{Escape}");
    expect([box().getAttribute("aria-expanded"), box().value]).toEqual(["false", "row"]);
    await user.keyboard("{Escape}");
    expect(box().value).toBe("");
    await user.keyboard("{Escape}");
    expect(pills()).toEqual(["kind=duct"]);
    await user.keyboard("{Escape}");
    expect(pills()).toEqual(["kind=duct"]);
    expect(document.activeElement).toBe(rows());
    expect(focus).toEqual([{ preventScroll: true }]);

    await user.click(box());
    await user.keyboard("{Escape}{Backspace}"); // empty box: reopen the last pill with its value selected
    expect([box().value, box().selectionStart, box().selectionEnd]).toEqual(["duct", 0, 4]);
    expect(screen.getAllByRole("option", { name: /pipe/ })).toHaveLength(1); // its values, counts live
    await user.keyboard("{Escape}");
    expect([pills(), box().value]).toEqual([["kind=duct"], ""]);
    await user.keyboard("{Backspace}{Backspace}");
    expect(pills()).toEqual([]);
  });

  it("2: IME confirmation never picks, moves the cursor or activates", async () => {
    const onPick = vi.fn();
    render(<Harness search onPick={onPick} />);
    await userEvent.click(box());
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    expect(pills()).toEqual([]);
    expect(box().getAttribute("aria-expanded")).toBe("true");
    act(() => rows().focus());
    fireEvent.keyDown(rows(), { key: "ArrowDown", isComposing: true });
    expect(of.cursor).toBeNull();
    fireEvent.keyDown(rows(), { key: "ArrowDown" });
    fireEvent.keyDown(rows(), { key: "Enter", isComposing: true });
    expect(of.cursor).toBe("r0");
    expect(onPick).not.toHaveBeenCalled();
  });

  it("3: focus never scrolls; only a key move scrolls, once", async () => {
    const focus = ourFocusCalls();
    const top = vi.spyOn(Element.prototype, "scrollTop", "set");
    const withNote = [{ key: "n", item: { ...make(1)[0]!, id: "n", note: true } }, ...NODES];
    const note = (i: Item) => !!i.note;
    const { rerender } = render(<Harness nodes={withNote} note={note} />);
    const user = userEvent.setup();
    await user.hover(screen.getByText("Row 3"));
    rerender(<Harness nodes={[...withNote]} note={note} />);
    fireEvent(window, new Event("resize"));
    expect(of.cursor).toBeNull(); // a list starts with no cursor (L149)
    await user.tab();
    expect(document.activeElement).toBe(rows());
    // First keyboard focus cursors the first visible row via `:focus-visible`, which jsdom 28 never matches
    // after a Tab (probed); the browser drive proves that clause. Here the cursor stays null and ArrowDown skips the note.
    expect(focus).toEqual([]);
    // TanStack writes the scroller's own offset back once on attach, moving nothing; nothing else writes.
    expect([moves, top.mock.calls.length]).toEqual([[0], 0]);
    scrollTo.mockClear();
    expect(
      Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView")!.value,
    ).not.toHaveBeenCalled();
    await user.keyboard("{ArrowDown}");
    expect(of.cursor).toBe("r0");
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it("4: one door — no key listener in src/list outside react-hotkeys", () => {
    const dir = join(import.meta.dirname, "..", "src", "list");
    for (const name of readdirSync(dir).filter((n) => /\.(ts|tsx)$/.test(n)))
      expect(readFileSync(join(dir, name), "utf8"), name).not.toMatch(
        /onKeyDown|onKeyUp|addEventListener\(["']key/,
      );
  });

  it("5: `/` focuses the focused pane's search, a textarea keeps it, and ArrowDown hands off to the rows", async () => {
    const user = userEvent.setup();
    render(
      <div data-pane>
        <button type="button">elsewhere</button>
        <Harness search />
        <textarea aria-label="composer" />
      </div>,
    );
    act(() => screen.getByText("elsewhere").focus());
    const focus = ourFocusCalls();
    await user.keyboard("/");
    expect(document.activeElement).toBe(box());
    expect(focus).toEqual([{ preventScroll: true }]);
    await user.click(screen.getByLabelText("composer"));
    await user.keyboard("/");
    expect([(document.activeElement as HTMLTextAreaElement).value, box().value]).toEqual(["/", ""]);
    await user.type(box(), "row 1{Enter}{ArrowDown}"); // committed words hand ArrowDown to the rows
    expect(document.activeElement).toBe(rows());
    expect(of.cursor).toBe("r1");
  });

  it("6: typing publishes once after 250 ms idle; a pick publishes now; an unknown version refuses", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); // RTL's async wrapper needs a real setTimeout
    const onQuery = vi.fn();
    render(<Harness search onQuery={onQuery} />);
    for (const words of ["r", "ro", "row"]) fireEvent.change(box(), { target: { value: words } });
    act(() => void vi.advanceTimersByTime(249));
    expect(onQuery).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(onQuery.mock.calls).toEqual([[{ words: "row", pills: [] }, "idle"]]);
    fireEvent.change(box(), { target: { value: "" } });
    for (const key of ["Escape", "ArrowDown", "Enter", "Enter"]) fireEvent.keyDown(box(), { key });
    expect(onQuery.mock.calls.at(-1)).toEqual([
      { words: "", pills: [{ field: "kind", value: "duct" }] },
      "now",
    ]);
    expect(queryCodec.decode('{"v":2}')).toHaveProperty("refused");
    expect(
      queryCodec.decode(
        queryCodec.encode({ words: "a b", pills: [{ field: "kind", value: "", not: true }] }),
      ),
    ).toEqual({
      words: "a b",
      pills: [{ field: "kind", value: "", not: true }],
    });
  });

  it("7: a second value for a field replaces its pill in place; counts exclude the field's own pill; zero counts are disabled", async () => {
    const user = userEvent.setup();
    render(<Harness search />);
    act(() =>
      of.setQuery(
        {
          words: "",
          pills: [
            { field: "kind", value: "duct" },
            { field: "level", value: "L1" },
          ],
        },
        "now",
      ),
    );
    expect([...of.counts("kind")]).toEqual([
      ["duct", 14],
      ["pipe", 13],
      ["fan", 0],
    ]);
    await user.click(box());
    await user.keyboard("{Enter}{ArrowDown}{Enter}"); // Kind → pipe
    expect(pills()).toEqual(["kind=pipe", "level=L1"]);
    await user.keyboard("{ArrowDown}{Enter}"); // Kind values again
    expect(screen.getByRole("option", { name: /fan/ }).getAttribute("aria-disabled")).toBe("true");
  });

  it("8: table sort, Shift+F, ArrowRight and the cell context menu anchor", async () => {
    const onCellMenu = vi.fn();
    const user = userEvent.setup();
    render(<Harness table onCellMenu={onCellMenu} />);
    const [kind, level] = screen.getAllByRole("columnheader");
    await user.click(screen.getByRole("button", { name: "Level" }));
    expect([kind!.getAttribute("aria-sort"), level!.getAttribute("aria-sort")]).toEqual([
      null,
      "ascending",
    ]);
    await user.click(screen.getByRole("button", { name: /Level/ }));
    expect(level!.getAttribute("aria-sort")).toBe("descending");
    const grid = screen.getByRole("grid");
    act(() => grid.focus());
    await user.keyboard("{ArrowDown}{ArrowRight}");
    expect(of.col).toBe(1);
    expect(grid.getAttribute("aria-activedescendant")).toMatch(/1$/);
    await user.keyboard("{Shift>}F{/Shift}");
    expect([box().getAttribute("aria-expanded"), document.activeElement]).toEqual(["true", box()]);
    const cell = screen.getAllByRole("gridcell")[1]!;
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    cell.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(onCellMenu).toHaveBeenCalledWith(cell, of.view[0]!.node.item, "level");
  });

  it("9: a hidden-then-shown pane keeps non-zero row heights", () => {
    rowHeight = 0; // display:none measures zero
    const { rerender } = render(<Harness table />);
    const body = () => screen.getAllByRole("row")[1]!.parentElement!;
    expect(body().style.height).toBe(`${40 * 24}px`);
    rowHeight = 24;
    rerender(<Harness table nodes={[...NODES]} />);
    expect(body().style.height).toBe(`${40 * 24}px`);
    expect(screen.getAllByRole("row")[2]!.style.transform).toBe("translateY(24px)");
  });
});
