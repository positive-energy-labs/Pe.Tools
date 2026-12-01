// @vitest-environment jsdom
/**
 * A pane's head and foot slots: drawn labelled on the open pane, and on its folded rail as the
 * icon (or the title without one) under the same accessible name. Every item is a native button in
 * the tab order, pressed here by pointer; the web's new-thread-act test presses one by keyboard.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { pane, split, type PaneDecl } from "@pe/agent-contracts";
import { Plus } from "lucide-react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { GraphLayoutView, type PaneApi } from "../src/components/lang/graph-layout";
import type { PaneSlots } from "../src/components/lang/pane-resize";

const panes = {
  list: { label: "List", purpose: "Choose one.", draws: [], verbs: [] },
  main: { label: "Main", purpose: "Read it.", draws: [], verbs: [] },
} satisfies Record<string, PaneDecl>;
const layout = split("s", { axis: "h", sized: "start", size: 240 }, pane("list"), pane("main"));
const bodies = { list: (p: PaneApi) => p("list body"), main: (p: PaneApi) => p("main body") };

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 900, 600),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function draw(folded: boolean) {
  const pressed: string[] = [];
  // A link carries an icon; a verb carries none (a verb's label is its only name).
  const slots: Record<string, PaneSlots> = {
    list: {
      head: [{ label: "New item", icon: Plus, press: () => void pressed.push("head link") }],
      foot: [{ label: "Refresh", press: () => void pressed.push("foot verb") }],
    },
  };
  render(
    <GraphLayoutView
      layout={layout}
      panes={panes}
      active={() => true}
      bodies={bodies}
      slots={slots}
      state={{ panes: { list: { folded } }, onChange() {} }}
    />,
  );
  return pressed;
}

// Pointer press of a control the keyboard reaches: a native button, focusable, in the tab order.
const press = (button: HTMLElement) => {
  expect(button.tagName).toBe("BUTTON");
  expect(button.tabIndex).toBe(0);
  button.focus();
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
};

test("the open pane draws its head items in its head and its foot items at its foot", () => {
  const pressed = draw(false);
  const list = screen.getByRole("region", { name: "List" });
  const head = list.querySelector<HTMLElement>("[data-slot=pane-header]")!;
  const foot = list.querySelector<HTMLElement>("[data-slot=pane-slot][data-at=foot]")!;
  expect(list.lastElementChild, "the foot comes after the body").toBe(foot);
  const link = within(head).getByRole("button", { name: "New item" });
  const verb = within(foot).getByRole("button", { name: "Refresh" });
  expect(link.textContent).toBe("New item");
  expect(verb.textContent).toBe("Refresh");
  expect(within(screen.getByRole("region", { name: "Main" })).queryAllByRole("button")).toEqual([]);
  press(link);
  press(verb);
  expect(pressed).toEqual(["head link", "foot verb"]);
});

test("the folded rail carries the head above its expand press and the foot below it", () => {
  const pressed = draw(true);
  expect(screen.queryByRole("region", { name: "List" })).toBeNull();
  const lip = screen
    .getByRole("button", { name: "Expand List" })
    .closest<HTMLElement>("[data-slot=pane-lip]")!;
  const order = [...lip.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
  expect(order).toEqual(["New item", "Expand List", "Refresh"]);
  const link = within(lip).getByRole("button", { name: "New item" });
  const verb = within(lip).getByRole("button", { name: "Refresh" });
  expect(link.textContent, "an item with an icon is its icon alone").toBe("");
  expect(link.querySelector("svg")).not.toBeNull();
  expect(verb.textContent, "an item without one is its title").toBe("Refresh");
  press(link);
  press(verb);
  expect(pressed).toEqual(["head link", "foot verb"]);
});
