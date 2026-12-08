// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { Command, type CommandGroup, type CommandItem } from "../src/components/lang/command";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
HTMLElement.prototype.scrollIntoView ??= () => {};

const FIND: readonly CommandGroup[] = [
  {
    key: "commands",
    label: "Commands",
    items: [
      { value: "cmd:vg", label: "Visibility/Graphics", meta: "VG" },
      { value: "cmd:tl", label: "Thin Lines", meta: "TL" },
      { value: "cmd:sync", label: "Synchronize with Central", refusal: "Held for the person" },
    ],
  },
  {
    key: "views",
    label: "Views",
    items: [
      { value: "view:1", label: "Level 1 - Mechanical", aside: "Floor Plan" },
      { value: "view:2", label: "Level 2 - Mechanical", aside: "Floor Plan" },
    ],
  },
  {
    key: "families",
    label: "Families",
    items: [{ value: "fam:1", label: "Supply Diffuser - Square" }],
  },
];

const PICK: readonly CommandGroup[] = [
  {
    key: "storage",
    label: "",
    items: ["String", "Integer", "Double", "ElementId"].map(
      (kind): CommandItem => ({ value: kind, label: kind }),
    ),
  },
];

function RankedHarness({ onPick }: { onPick: (value: string) => void }) {
  const [query, setQuery] = useState("");
  const groups = FIND.map((group) => ({
    ...group,
    items: group.items.filter((item) =>
      String(item.label).toLowerCase().includes(query.toLowerCase()),
    ),
  }));
  return (
    <Command
      label="Find in Revit"
      placeholder="Find a command, view or family"
      groups={groups}
      query={query}
      onQueryChange={setQuery}
      onPick={(item) => onPick(item.value)}
      empty={<div>nothing matches</div>}
    />
  );
}

function FilteredHarness({ onPick }: { onPick: (value: string) => void }) {
  return (
    <Command
      label="Storage type"
      placeholder="Storage type"
      groups={PICK}
      onPick={(item) => onPick(item.value)}
      empty={<div>no storage types match</div>}
    />
  );
}

const inputValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    input.focus();
    inputValueSetter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function pressKey(target: HTMLElement, key: string) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

function expectActiveOption(container: HTMLElement, expectedValue: string | null) {
  const input = container.querySelector<HTMLInputElement>('input[role="combobox"]');
  expect(input).not.toBeNull();
  const visibleSelected = Array.from(
    container.querySelectorAll<HTMLElement>('[role="option"][aria-selected="true"]'),
  ).filter((el) => !el.closest("[hidden]"));

  if (expectedValue === null) {
    expect(visibleSelected).toHaveLength(0);
    expect(input!.getAttribute("aria-activedescendant")).toBeNull();
    return;
  }

  expect(visibleSelected).toHaveLength(1);
  const option = visibleSelected[0]!;
  expect(option.dataset.value).toBe(expectedValue);
  expect(option.id).toBeTruthy();
  expect(input!.getAttribute("aria-activedescendant")).toBe(option.id);
}

describe("Command aria-activedescendant (D-B2-1)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("keeps aria-activedescendant synced across ranked query changes, arrows, sole result, held-only, and empty", () => {
    const picked: string[] = [];
    act(() => root.render(<RankedHarness onPick={(value) => picked.push(value)} />));

    const input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    expectActiveOption(host, "cmd:vg");

    // Ranked query narrows to two views -> active descendant immediately points at view:1
    setInputValue(input, "mechanical");
    expectActiveOption(host, "view:1");

    // ArrowDown -> view:2, ArrowUp -> view:1
    pressKey(input, "ArrowDown");
    expectActiveOption(host, "view:2");
    pressKey(input, "ArrowUp");
    expectActiveOption(host, "view:1");

    // Ranked query narrows to sole result -> stays pointed at fam:1 even after ArrowDown/ArrowUp
    setInputValue(input, "diffuser");
    expectActiveOption(host, "fam:1");
    pressKey(input, "ArrowDown");
    expectActiveOption(host, "fam:1");
    pressKey(input, "ArrowUp");
    expectActiveOption(host, "fam:1");

    // Held/refused only -> no active descendant
    setInputValue(input, "synchronize");
    expectActiveOption(host, null);

    // Empty -> no active descendant
    setInputValue(input, "zzzz-no-match");
    expectActiveOption(host, null);

    // Recovering query -> active descendant restored
    setInputValue(input, "mechanical");
    expectActiveOption(host, "view:1");
    pressKey(input, "Enter");
    expect(picked).toEqual(["view:1"]);
  });

  it("keeps aria-activedescendant synced in filtered mode including sole result + arrows and empty", () => {
    const picked: string[] = [];
    act(() => root.render(<FilteredHarness onPick={(value) => picked.push(value)} />));

    const input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    expectActiveOption(host, "String");

    // Filter down to sole result Double
    setInputValue(input, "dou");
    expectActiveOption(host, "Double");

    // ArrowDown and ArrowUp on sole result keep active descendant on Double
    pressKey(input, "ArrowDown");
    expectActiveOption(host, "Double");
    pressKey(input, "ArrowUp");
    expectActiveOption(host, "Double");

    pressKey(input, "Enter");
    expect(picked).toEqual(["Double"]);

    // No matches clears active descendant
    setInputValue(input, "zzzz");
    expectActiveOption(host, null);

    // Clearing restores first option
    setInputValue(input, "");
    expectActiveOption(host, "String");
  });
});
