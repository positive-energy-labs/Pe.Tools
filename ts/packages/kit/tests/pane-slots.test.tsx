// @vitest-environment jsdom
/**
 * A pane's head and foot slots: drawn labelled on the open pane, and on its folded rail as the
 * icon (or the title without one) under the same accessible name. Every item is a native button in
 * the tab order, pressed here by pointer; the web's new-thread-act test presses one by keyboard.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { pane, split, type PaneDecl } from "@pe/agent-contracts";
import { Plus } from "lucide-react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { GraphLayoutView, type PaneApi } from "../src/components/lang/graph-layout";
import type { PaneSlots } from "../src/components/lang/pane-resize";
import type { GraphLayoutState } from "../src/components/lang/graph-layout";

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

test("a link item is an anchor to its address, and a plain press runs it in place", () => {
  const pressed: string[] = [];
  render(
    <GraphLayoutView
      layout={layout}
      panes={panes}
      active={() => true}
      bodies={bodies}
      slots={{
        list: {
          head: [
            {
              label: "Open",
              icon: Plus,
              href: "/there?x=1",
              press: () => void pressed.push("in place"),
            },
          ],
        },
      }}
      state={{ panes: {}, onChange() {} }}
    />,
  );
  const link = within(screen.getByRole("region", { name: "List" })).getByRole("link", {
    name: "Open",
  });
  expect(link.tagName).toBe("A");
  expect(link.getAttribute("href")).toBe("/there?x=1");
  const plain = fireEvent.click(link);
  expect(plain, "a plain press stays in place").toBe(false);
  expect(fireEvent.click(link, { ctrlKey: true }), "a modified press is the browser's").toBe(true);
  expect(pressed).toEqual(["in place"]);
});

test("a keyboard fold hands focus to the expand press, so Enter reopens the pane", async () => {
  function Folding() {
    const [state, setState] = useState<GraphLayoutState>({});
    return (
      <GraphLayoutView
        layout={layout}
        panes={panes}
        active={() => true}
        bodies={bodies}
        slots={{ list: { head: [{ label: "New item", icon: Plus, press() {} }] } }}
        state={{ panes: state, onChange: setState }}
      />
    );
  }
  render(<Folding />);
  // Enter on a focused native button is its click (the kit has no user-event); the fold reads
  // focus to tell a keyboard press from a pointer one.
  const enter = () => fireEvent.click(document.activeElement!);
  screen.getByRole("button", { name: "Fold List" }).focus();
  enter();
  await waitFor(() => expect(screen.queryByRole("region", { name: "List" })).toBeNull());
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Expand List");
  enter();
  await waitFor(() => expect(screen.getByRole("region", { name: "List" })).toBeTruthy());
});
