// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  compareValues,
  listOf,
  matchesNumericWord,
  matchesSearchable,
  matchesTableQuery,
  rowDamage,
  type Column,
} from "../src/components/collection/engine";
import {
  ListView,
  PlainList,
  emptyListState,
  listColumns,
  useList,
} from "../src/components/lang/list";
import { ReadCell, Table, TableFrame, verdictInk } from "../src/components/master-table/index";

HTMLElement.prototype.scrollIntoView ??= () => {};
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(ui: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(ui);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe("unified engine primitives", () => {
  it("compares values naturally with Intl.Collator and places empty values last", () => {
    expect(compareValues("Level 2", "Level 10")).toBeLessThan(0);
    expect(compareValues("alpha", "ALPHA")).toBe(0);
    expect(compareValues(4, 12)).toBeLessThan(0);
    expect(compareValues(undefined, "a")).toBeGreaterThan(0);
    expect(compareValues("a", null)).toBeLessThan(0);
  });

  it("matches standalone numeric words without false substring hits", () => {
    expect(matchesNumericWord("Level 4 Supply", "4")).toBe(true);
    expect(matchesNumericWord("4.0 ea", "4")).toBe(true);
    expect(matchesNumericWord("1,200 CFM", "1200")).toBe(true);
    expect(matchesNumericWord("Level 14", "4")).toBe(false);
    expect(matchesNumericWord("0.4 in-wg", "4")).toBe(false);
    expect(matchesNumericWord("-4 deg", "4")).toBe(false);
    expect(matchesNumericWord("A-104", "4")).toBe(false);
  });

  it("matches searchable text, element IDs, quoted phrases, and negations", () => {
    const s = { text: ["Supply Air Fan", "Level 4"], ids: [551234] };
    expect(matchesSearchable(s, '"supply air" 4')).toBe(true);
    expect(matchesSearchable(s, "551234")).toBe(true);
    expect(matchesSearchable(s, "fan !exhaust")).toBe(true);
    expect(matchesSearchable(s, "fan !supply")).toBe(false);
  });

  it("evaluates structured Table query clauses", () => {
    interface Row {
      id: string;
      name: string;
      cfm: number;
      status: string;
    }
    const cols: Column<Row>[] = [
      { key: "name", label: "Name", search: (r) => r.name, cell: (r) => r.name },
      {
        key: "cfm",
        label: "CFM",
        condition: { kind: "number", read: (r) => r.cfm },
        cell: (r) => r.cfm,
      },
      { key: "status", label: "Status", facet: (r) => r.status, cell: (r) => r.status },
    ];
    const row: Row = { id: "1", name: "EF-1", cfm: 1200, status: "ready" };
    expect(matchesTableQuery(row, "cfm>=1000 status=ready", cols)).toBe(true);
    expect(matchesTableQuery(row, "cfm>1500", cols)).toBe(false);
    expect(matchesTableQuery(row, "status!=broken name~ef", cols)).toBe(true);
    expect(matchesTableQuery(row, "status=", cols)).toBe(false);
    expect(matchesTableQuery(row, "status!=", cols)).toBe(true);
  });

  it("resolves blocking damage from row, StateColumn, and alarm VerdictColumn", () => {
    type R = { id: string; damage?: string; alarm?: boolean };
    const cols: Column<R>[] = [
      {
        key: "v",
        label: "Verdict",
        verdict: (r) => (r.alarm ? { word: "Blocked", tone: "alarm", note: "Missing flow" } : null),
      },
    ];
    expect(rowDamage({ id: "1", damage: "Direct blocker" }, cols)).toBe("Direct blocker");
    expect(rowDamage({ id: "2", alarm: true }, cols)).toBe("Missing flow");
    expect(rowDamage({ id: "3" }, cols)).toBeNull();
  });

  it("retains previous rows in listOf during loading and failed readings", () => {
    const loading = listOf(
      { state: "loading", requestId: "r1", deadline: 1, previous: [1, 2] },
      (x) => x,
    );
    expect(loading.items).toEqual([1, 2]);
    expect(loading.status).toBe("pending");

    const failed = listOf({ state: "failed", message: "timeout", previous: [3] }, (x) => x);
    expect(failed.items).toEqual([3]);
    expect(failed.status).toBe("failed");
    expect(failed.failure).toBe("timeout");
  });

  it("exports listColumns priority attributes and verdictInk token refs", () => {
    const cols = listColumns({ cfm: { kind: "number", priority: 1 } });
    expect(cols.cfm).toEqual({ "data-list-column": "number", "data-priority": 1 });
    expect(verdictInk("alarm")).toBe("var(--pe-alarm)");
    expect(verdictInk()).toBe("var(--pe-ink-2)");
  });
});

describe("ListView & PlainList", () => {
  interface Item {
    id: string;
    name: string;
    group: string;
    damage?: string;
  }

  function Harness({
    items,
    plain = false,
    onPick,
  }: {
    items: Item[];
    plain?: boolean;
    onPick?: (item: Item) => void;
  }) {
    const list = useList({
      items,
      keyOf: (i) => i.id,
      search: (i) => ({ text: [i.name, i.group] }),
      groups: {
        of: (i) => i.group,
        order: ["Alpha", "Beta"],
        collapsible: ["Alpha", "Beta"],
      },
      sorts: { name: (i) => i.name },
      initialState: emptyListState(),
      onPick,
    });
    const Comp = plain ? PlainList : ListView;
    return (
      <Comp
        aria-label="items"
        list={list}
        empty={{ message: "Nothing here", exit: "Add an item" }}
        row={(i) => ({ label: i.name, damage: i.damage })}
      />
    );
  }

  it("renders grouped rows, auto-shows search bar above 7 items, and omits search in PlainList", () => {
    const items: Item[] = Array.from({ length: 9 }, (_, i) => ({
      id: `i${i}`,
      name: `Item ${i + 1}`,
      group: i < 4 ? "Alpha" : "Beta",
      damage: i === 0 ? "Missing airflow" : undefined,
    }));

    const onPick = vi.fn();
    const host = mount(<Harness items={items} onPick={onPick} />);

    expect(host.querySelector("[data-list-view][aria-label='items']")).not.toBeNull();
    expect(host.querySelector("[data-list-bar]")).not.toBeNull();
    expect(host.querySelectorAll("[data-slot='row']")).toHaveLength(9);
    expect(host.querySelector("[data-key='i0']")?.getAttribute("data-damage")).toBe(
      "Missing airflow",
    );

    // Click row triggers pick + selection
    act(() => {
      host.querySelector<HTMLElement>("[data-key='i1']")?.click();
    });
    expect(onPick).toHaveBeenCalledWith(items[1], { reading: "ready" });
    expect(host.querySelector("[data-key='i1']")?.hasAttribute("data-selected")).toBe(true);

    // PlainList hides search chrome
    act(() => root!.unmount());
    root = null;
    container?.remove();
    const plainHost = mount(<Harness items={items} plain />);
    expect(plainHost.querySelector("[data-list-bar]")).toBeNull();
  });

  it("renders scope empty state when empty", () => {
    const host = mount(<Harness items={[]} />);
    expect(host.textContent).toContain("Nothing here");
    expect(host.textContent).toContain("Add an item");
  });
});

describe("Table & TableFrame", () => {
  interface Row {
    id: string;
    name: string;
    flow: number;
  }
  const rows: Row[] = [
    { id: "r2", name: "EF-10", flow: 500 },
    { id: "r1", name: "EF-2", flow: 1200 },
  ];
  const columns: Column<Row>[] = [
    {
      key: "name",
      label: "Name",
      lock: true,
      sort: (r) => r.name,
      search: (r) => r.name,
      cell: (r) => <ReadCell value={r.name} />,
    },
    {
      key: "flow",
      label: "Flow",
      right: true,
      sort: (r) => r.flow,
      cell: (r) => <ReadCell value={r.flow} />,
    },
  ];

  it("renders semantic grid table and toggles aria-sort on th only", () => {
    const host = mount(<Table label="Fans" rows={rows} columns={columns} rowKey={(r) => r.id} />);
    const table = host.querySelector("table[data-table][role='grid']");
    expect(table).not.toBeNull();
    expect(table?.getAttribute("aria-rowcount")).toBe("2");
    expect(table?.getAttribute("aria-colcount")).toBe("2");

    const nameTh = host.querySelector("th[data-column-key='name']");
    const flowTh = host.querySelector("th[data-column-key='flow']");
    expect(nameTh?.hasAttribute("aria-sort")).toBe(false);
    expect(nameTh?.hasAttribute("data-lock")).toBe(true);

    const sortBtn = nameTh?.querySelector<HTMLButtonElement>("button[data-colhead-trigger]");
    expect(sortBtn?.getAttribute("aria-description")).toBe("Sortable");

    act(() => sortBtn?.click());
    expect(nameTh?.getAttribute("aria-sort")).toBe("ascending");
    expect(flowTh?.hasAttribute("aria-sort")).toBe(false);
    // Natural sort puts EF-2 before EF-10
    const orderedKeys = [...host.querySelectorAll("tbody tr[data-key]")].map((tr) =>
      tr.getAttribute("data-key"),
    );
    expect(orderedKeys).toEqual(["r1", "r2"]);

    // Second click reverses to descending
    act(() => sortBtn?.click());
    expect(nameTh?.getAttribute("aria-sort")).toBe("descending");
  });

  it("renders TableFrame with filter input and workbench trigger", () => {
    const host = mount(
      <TableFrame
        title="Schedule"
        count={rows.length}
        label="Fans"
        rows={rows}
        columns={columns}
        rowKey={(r) => r.id}
      />,
    );
    expect(host.querySelector("input[type='search']")).not.toBeNull();
    expect(host.textContent).toContain("Schedule");
    expect(host.textContent).toContain("View");
  });

  it("renders grouped column headers cleanly without leaking function text", () => {
    const groupedCols: Column<Row>[] = [
      { key: "name", label: "Name", group: "Identity", cell: (r) => <ReadCell value={r.name} /> },
      { key: "flow", label: "Flow", group: "Identity", cell: (r) => <ReadCell value={r.flow} /> },
    ];
    const host = mount(
      <Table label="Grouped" rows={rows} columns={groupedCols} rowKey={(r) => r.id} />,
    );
    const theadText = host.querySelector("thead")?.textContent ?? "";
    expect(theadText).toContain("Identity");
    expect(theadText).not.toContain("=>");
  });

  it("focuses search input on global '/' shortcut in TableFrame and ListView", () => {
    const host = mount(
      <TableFrame
        title="Schedule"
        count={rows.length}
        label="Fans"
        rows={rows}
        columns={columns}
        rowKey={(r) => r.id}
      />,
    );
    const input = host.querySelector<HTMLInputElement>("input[type='search']")!;
    expect(document.activeElement).not.toBe(input);
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    });
    expect(document.activeElement).toBe(input);
  });

  it("filters to empty with clear-search recovery in ListView and collapses sticky sections", () => {
    interface Item {
      id: string;
      name: string;
      group: string;
    }
    const items: Item[] = Array.from({ length: 8 }, (_, i) => ({
      id: `k${i}`,
      name: `Unit ${i}`,
      group: i < 4 ? "North" : "South",
    }));
    function Box() {
      const list = useList({
        items,
        keyOf: (i) => i.id,
        search: (i) => ({ text: [i.name, i.group] }),
        groups: { of: (i) => i.group, order: ["North", "South"], collapsible: ["North", "South"] },
      });
      return (
        <ListView
          aria-label="units"
          list={list}
          empty={{ message: "Empty", exit: "Add one" }}
          row={(i) => ({ label: i.name })}
        />
      );
    }
    const host = mount(<Box />);
    const heads = host.querySelectorAll<HTMLButtonElement>("[data-list-section-head]");
    expect(heads).toHaveLength(2);
    expect(host.querySelectorAll("[data-slot='row']")).toHaveLength(8);

    // Collapse North section
    act(() => heads[0]!.click());
    expect(host.querySelectorAll("[data-slot='row']")).toHaveLength(4);

    // Filter to nothing shows Clear search recovery button
    const input = host.querySelector<HTMLInputElement>("input[type='search']")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        input,
        "zzzz-nonexistent",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.textContent).toContain("No matching units");
    const clearBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Clear search"),
    );
    expect(clearBtn).toBeDefined();
    act(() => clearBtn!.click());
    expect(host.querySelectorAll("[data-slot='row']")).toHaveLength(4);
  });
});
