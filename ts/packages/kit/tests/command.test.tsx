// @vitest-environment jsdom
// The focused combobox must name the selected row (`aria-activedescendant` = the `aria-selected` row's id)
// after every query change and keyboard move, in both modes (crusade one-surface-20261208, D-B2-1).
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { Command, type CommandGroup } from "../src/components/lang/command";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

const STORAGE = ["Double", "Integer", "String", "ElementId"].map((value) => ({
  value,
  label: value,
}));
const VIEWS = ["Level 1", "Level 2", "Section A", "Section B", "Sheet 101"].map((value) => ({
  value,
  label: value,
}));

function Filtered() {
  return (
    <Command
      label="Storage type"
      groups={[{ key: "storage", label: "", items: STORAGE }]}
      onPick={() => {}}
      empty="none"
    />
  );
}

function Ranked() {
  const [query, setQuery] = useState("");
  const groups: CommandGroup[] = [
    {
      key: "views",
      label: "Views",
      items: VIEWS.filter((v) => v.value.toLowerCase().includes(query.toLowerCase())),
    },
  ];
  return (
    <Command
      label="Find"
      groups={groups}
      onPick={() => {}}
      empty="none"
      query={query}
      onQueryChange={setQuery}
    />
  );
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const input = () => host.querySelector<HTMLInputElement>("[cmdk-input]")!;
const type = (text: string) =>
  act(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
const key = (name: string) =>
  act(() => {
    input().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
  });
const expectExposed = () => {
  const selected = host.querySelector('[cmdk-item][aria-selected="true"]');
  expect(selected).not.toBeNull();
  expect(input().getAttribute("aria-activedescendant")).toBe(selected!.id);
};

it.each([
  ["filtered", Filtered, ["dou", "", "str", "d"]],
  ["ranked", Ranked, ["sec", "level", "", "sheet"]],
] as const)("exposes the selected row after each query and key move (%s)", (_, View, queries) => {
  act(() => root.render(<View />));
  input().focus();
  expectExposed();
  for (const query of queries) {
    type(query);
    expectExposed();
    key("ArrowDown");
    expectExposed();
    key("ArrowUp");
    expectExposed();
  }
});
