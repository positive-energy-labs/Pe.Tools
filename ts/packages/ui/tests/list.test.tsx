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
  Table,
  useCollection,
  type Collection,
  type CollectionInput,
  type RowParts,
} from "../src/list/index.tsx";

type Item = { id: string; name: string; kind: string; level: string };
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
  { field: "kind", cell: (i: Item) => i.kind },
  { field: "level", cell: (i: Item) => i.level },
];

let of!: Collection<Item>;
type HarnessProps = Partial<CollectionInput<Item>> & {
  table?: boolean;
  search?: boolean;
  row?: (i: Item) => RowParts;
};
function Harness({ table, search, row = (i) => ({ title: i.name }), ...input }: HarnessProps) {
  of = useCollection<Item>({ nodes: NODES, text, fields: FIELDS, onPick: () => {}, ...input });
  return table ? (
    <Table of={of} label="Things" columns={COLUMNS} />
  ) : (
    <List of={of} label="Things" row={row} search={search} />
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
const box = () => screen.getByRole<HTMLInputElement>("searchbox");
const rows = () => screen.getByRole("listbox", { name: "Things" });

describe("list falsifiers", () => {
  it("1: Escape in search clears the keywords, then lets the key through", async () => {
    const user = userEvent.setup();
    render(<Harness search />);
    await user.type(box(), "row");
    await user.keyboard("{Escape}");
    expect([box().value, of.query.keywords]).toEqual(["", ""]);
    const second = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    box().dispatchEvent(second);
    expect([second.defaultPrevented, document.activeElement]).toEqual([false, box()]);
  });

  it("2: IME confirmation never picks, moves the cursor or activates", async () => {
    const onPick = vi.fn();
    render(<Harness search onPick={onPick} />);
    await userEvent.type(box(), "row");
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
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
    const { rerender } = render(<Harness />);
    const user = userEvent.setup();
    await user.hover(screen.getByText("Row 3"));
    rerender(<Harness nodes={[...NODES]} />);
    fireEvent(window, new Event("resize"));
    expect(of.cursor).toBeNull(); // a list starts with no cursor (L149)
    await user.tab();
    expect(document.activeElement).toBe(rows());
    // First keyboard focus cursors the first visible row via `:focus-visible`, which jsdom 28 never matches
    // after a Tab (probed); the browser drive proves that clause. Here the cursor stays null.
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
    await user.type(box(), "row 1{ArrowDown}"); // ArrowDown hands off to the rows
    expect(document.activeElement).toBe(rows());
    expect(of.cursor).toBe("r1");
  });

  it("6: typing publishes once after 250 ms idle; a clear publishes now and keeps v; pills filter by equality", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); // RTL's async wrapper needs a real setTimeout
    const onQuery = vi.fn();
    const { rerender } = render(<Harness search onQuery={onQuery} />);
    for (const keywords of ["r", "ro", "row"])
      fireEvent.change(box(), { target: { value: keywords } });
    act(() => void vi.advanceTimersByTime(249));
    expect(onQuery).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(onQuery.mock.calls).toEqual([[{ v: 1, keywords: "row", pills: [] }, "idle"]]);
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(onQuery.mock.calls.at(-1)).toEqual([{ v: 1, keywords: "", pills: [] }, "now"]);
    const pill = (op: string, field = "kind") => ({
      v: 1,
      keywords: "",
      pills: [{ field, op, value: "duct" }],
    });
    rerender(<Harness search query={pill("=")} />);
    expect(of.shown).toBe(14);
    rerender(<Harness search query={pill("~")} />); // an operator ui does not know never broadens
    expect(of.shown).toBe(0);
    rerender(<Harness search query={pill("=", "room")} />); // an undeclared field's pill is ignored
    expect(of.shown).toBe(40);
    rerender(<Harness search query={{ v: 7, keywords: "zzz", pills: [] }} onQuery={onQuery} />);
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(onQuery.mock.calls.at(-1)).toEqual([{ v: 7, keywords: "", pills: [] }, "now"]);
  });

  it("8: table sort marks only the sorted head", async () => {
    const user = userEvent.setup();
    render(<Harness table />);
    const [kind, level] = screen.getAllByRole("columnheader");
    await user.click(screen.getByRole("button", { name: "Level" }));
    expect([kind!.getAttribute("aria-sort"), level!.getAttribute("aria-sort")]).toEqual([
      null,
      "ascending",
    ]);
    await user.click(screen.getByRole("button", { name: /Level/ }));
    expect(level!.getAttribute("aria-sort")).toBe("descending");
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

  it("10: a head with a subject picks on Enter and is found by its own label; a bare head folds", () => {
    const onPick = vi.fn();
    const run = (id: string, name: string) => ({ id, name, kind: "run", level: "L1" });
    const tree = [
      { key: "fc17", item: run("fc17", "FC-17"), children: nodesOf(make(3, "Seg")) },
      {
        key: "grp",
        item: run("grp", "Group"),
        children: nodesOf(make(2, "Leaf")).map((n) => ({ ...n, key: `g${n.key}` })),
      },
    ];
    const subject = (i: Item) => (i.kind === "run" && i.id !== "grp" ? i.id : "");
    render(<Harness search nodes={tree} subject={subject} onPick={onPick} />);
    act(() => rows().focus());
    fireEvent.keyDown(rows(), { key: "ArrowDown" });
    fireEvent.keyDown(rows(), { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("fc17");
    expect(screen.getByText("FC-17").closest("[data-subject]")!.getAttribute("data-subject")).toBe(
      "fc17",
    );
    act(() => of.setCursor("grp"));
    fireEvent.keyDown(rows(), { key: "Enter" });
    expect([onPick.mock.calls.length, of.open.has("grp")]).toEqual([1, false]);
    act(() => of.setQuery({ v: 1, keywords: "fc-17", pills: [] }, "now"));
    expect(of.view.map((e) => e.node.key)).toEqual(["fc17"]);
  });

  it("11: Enter on a control inside a row presses the control, not the row", () => {
    const onPick = vi.fn();
    const press = vi.fn();
    const row = (i: Item) => ({
      title: i.name,
      trail: (
        <button type="button" onClick={press}>
          Act {i.id}
        </button>
      ),
    });
    render(<Harness row={row} onPick={onPick} />);
    const button = screen.getByRole("button", { name: "Act r0" });
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    button.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false); // the browser's own Enter-to-click proceeds
    fireEvent.click(button);
    expect([press.mock.calls.length, onPick.mock.calls.length]).toEqual([1, 0]);
  });

  it("12: a table header sorts only a declared field", () => {
    function Undeclared() {
      of = useCollection<Item>({ nodes: NODES, text, fields: FIELDS, onPick: () => {} });
      return (
        <Table
          of={of}
          label="Things"
          columns={[...COLUMNS, { field: "name", cell: (i: Item) => i.name }]}
        />
      );
    }
    render(<Undeclared />);
    const name = screen.getByRole("button", { name: "name" });
    expect(name).toHaveProperty("disabled", true);
    fireEvent.click(name);
    expect(of.sort).toBeNull();
  });

  it("13: a row draws its sub line and marks a failed title", () => {
    render(<Harness row={(i) => ({ title: i.name, sub: `sub ${i.id}`, failed: i.id === "r1" })} />);
    expect(screen.getByText("sub r0").closest(".pe-title")!.textContent).toBe("Row 0sub r0");
    expect(screen.getByText("Row 1").closest("[data-failed]")).not.toBeNull();
    expect(screen.getByText("Row 0").closest("[data-failed]")).toBeNull();
  });

  it("14: aria-activedescendant tracks active item changes", () => {
    render(<Harness />);
    expect(rows().getAttribute("aria-activedescendant")).toBeNull();
    act(() => rows().focus());
    fireEvent.keyDown(rows(), { key: "ArrowDown" });
    const firstId = rows().getAttribute("aria-activedescendant");
    expect(firstId).toBeTruthy();
    expect(document.getElementById(firstId!)!.textContent).toBe("Row 0");
    fireEvent.keyDown(rows(), { key: "ArrowDown" });
    const secondId = rows().getAttribute("aria-activedescendant");
    expect(secondId).toBeTruthy();
    expect(secondId).not.toBe(firstId);
    expect(document.getElementById(secondId!)!.textContent).toBe("Row 1");
    fireEvent.keyDown(rows(), { key: "ArrowUp" });
    expect(rows().getAttribute("aria-activedescendant")).toBe(firstId);
    act(() => of.setCursor(null));
    expect(rows().getAttribute("aria-activedescendant")).toBeNull();
  });
});
