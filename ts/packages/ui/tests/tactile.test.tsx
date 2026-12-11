/**
 * `@pe/ui/tactile`: the facade over the SDK controls (ADR 0070). jsdom has no top layer, layout or
 * animations, so `showPopover` / `hidePopover` are recorded stubs and row boxes are faked for the
 * pointer drag. These prove wiring, in-place rendering, state and callbacks; the browser drive
 * proves motion, placement and feel.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as tactile from "../src/tactile/index.tsx";
import {
  Combobox,
  ComboboxClear,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxField,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
  Slider,
  Sortable,
} from "../src/tactile/index.tsx";

/** Every element the SDK put in (`show`) or took out of (`hide`) the top layer, in order. */
const topLayer: string[] = [];
const slot = (el: Element) => el.getAttribute("data-slot");
HTMLElement.prototype.showPopover = function () {
  topLayer.push(`show:${slot(this)}`);
};
HTMLElement.prototype.hidePopover = function () {
  topLayer.push(`hide:${slot(this)}`);
};
Element.prototype.getAnimations = () => [];
Element.prototype.scrollIntoView = () => {};
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

// jsdom's own sheet hides every [popover]; with no top layer to open them, show them all.
document.head.append(
  Object.assign(document.createElement("style"), {
    textContent: "[popover] { display: block !important }",
  }),
);

beforeEach(() => void topLayer.splice(0));
afterEach(cleanup);

const user = () => userEvent.setup();
/** Focus moves and exits land a frame after the event that caused them. */
const settled = () => act(settle);
const bySlot = (name: string, within: ParentNode = document) => [
  ...within.querySelectorAll<HTMLElement>(`[data-slot="${name}"]`),
];
const button = (name: string) => screen.getByRole("button", { name });

describe("Popover", () => {
  const Nested = (p: { onOuter?: (open: boolean) => void }) => (
    <section data-testid="host">
      <Popover onOpenChange={p.onOuter}>
        <PopoverTrigger>Configure</PopoverTrigger>
        <PopoverContent aria-label="Configure rules" side="bottom" align="start">
          <PopoverTitle>Configure rules</PopoverTitle>
          <PopoverDescription>Priority decides which alarm shows first.</PopoverDescription>
          <Popover>
            <PopoverTrigger>Priority</PopoverTrigger>
            <PopoverContent aria-label="Priority">
              <button type="button" data-subject="duct:1">
                Duct 1
              </button>
            </PopoverContent>
          </Popover>
          <PopoverClose>Done</PopoverClose>
        </PopoverContent>
      </Popover>
    </section>
  );
  const openBoth = async (u = user()) => {
    await u.click(button("Configure"));
    await settled();
    await u.click(button("Priority"));
    await settled();
    return u;
  };

  it("opens anchored content with the tactile face and closes from its Close part", async () => {
    const onOuter = vi.fn();
    render(<Nested onOuter={onOuter} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    const u = user();
    await u.click(button("Configure"));
    await settled();
    const panel = screen.getByRole("dialog", { name: "Configure rules" });
    expect(panel.className).toBe("pe-float pe-float-panel");
    expect(panel.dataset.side).toBe("bottom");
    expect(panel.dataset.align).toBe("start");
    expect(button("Configure").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Configure rules", { selector: "[data-slot]" }).className).toBe(
      "pe-float-title",
    );
    expect(screen.getByText(/Priority decides/).className).toBe("pe-float-desc");
    await u.click(button("Done"));
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onOuter.mock.calls.map(([open]) => open)).toEqual([true, false]);
  });

  it("renders in place in the top layer, so a DOM-scoped host still contains an open popover's subjects", async () => {
    render(<Nested />);
    await openBoth();
    const host = screen.getByTestId("host");
    const subject = document.querySelector("[data-subject='duct:1']")!;
    // AttentionScope's test: `host.contains(node)`. A portal to <body> would fail it.
    expect(host.contains(subject)).toBe(true);
    const [outer, inner] = bySlot("popover-content");
    expect(outer!.contains(inner!)).toBe(true);
    expect(outer!.parentElement).toBe(host);
    for (const el of [outer!, inner!]) expect(el.getAttribute("popover")).toBe("manual");
    expect(topLayer).toEqual(["show:popover-content", "show:popover-content"]);
    expect(document.body.children).toHaveLength(1);
  });

  it("Escape closes the nested chain innermost first", async () => {
    render(<Nested />);
    const u = await openBoth();
    expect(screen.getAllByRole("dialog")).toHaveLength(2);
    await u.keyboard("{Escape}");
    await settled();
    expect(screen.queryByRole("dialog", { name: "Priority" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Configure rules" })).toBeTruthy();
    expect(button("Configure").getAttribute("aria-expanded")).toBe("true");
    await u.keyboard("{Escape}");
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a press outside dismisses; a controlled popover can refuse Escape and stay armed", async () => {
    function Armed() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <Popover
            open={open}
            onOpenChange={(next, details) => {
              if (!next && details.reason === "escape-key") return details.cancel();
              setOpen(next);
            }}
          >
            <PopoverTrigger>Write to Revit</PopoverTrigger>
            <PopoverContent aria-label="Review">
              <button type="button">Synchronize</button>
            </PopoverContent>
          </Popover>
          <button type="button">Elsewhere</button>
        </>
      );
    }
    render(<Armed />);
    const u = user();
    await u.click(button("Write to Revit"));
    await settled();
    await u.keyboard("{Escape}");
    await settled();
    expect(screen.getByRole("dialog", { name: "Review" })).toBeTruthy();
    await u.click(button("Elsewhere"));
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Dialog and Drawer", () => {
  const Modals = () => (
    <section data-testid="host">
      <Dialog>
        <DialogTrigger>Rename</DialogTrigger>
        <DialogContent>
          <DialogTitle>Rename system</DialogTitle>
          <DialogDescription>The name shows on every sheet.</DialogDescription>
          <DialogClose>Cancel</DialogClose>
        </DialogContent>
      </Dialog>
      <Drawer side="right" modal>
        <DrawerTrigger>Tune rules</DrawerTrigger>
        <DrawerContent>
          <DrawerTitle>Tune rules</DrawerTitle>
          <DrawerDescription>Velocity band and priority.</DrawerDescription>
          <button type="button" data-subject="rule:1">
            Rule 1
          </button>
          <DrawerClose>Close</DrawerClose>
        </DrawerContent>
      </Drawer>
    </section>
  );

  it("the dialog is modal, named by its title, and draws its blurred backdrop itself", async () => {
    render(<Modals />);
    const u = user();
    await u.click(button("Rename"));
    await settled();
    const dialog = screen.getByRole("dialog", { name: "Rename system" });
    expect(dialog.className).toBe("pe-dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-describedby")).toBe(
      screen.getByText(/shows on every sheet/).id,
    );
    const [backdrop] = bySlot("dialog-backdrop");
    expect(backdrop!.className).toBe("pe-backdrop");
    expect(screen.getByTestId("host").contains(dialog)).toBe(true);
    expect(topLayer).toEqual(["show:dialog-backdrop", "show:dialog-content"]);
    await u.keyboard("{Escape}");
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bySlot("dialog-backdrop")).toEqual([]);
  });

  it("the drawer slides in from its side behind a backdrop, in place, and closes on Escape or Close", async () => {
    render(<Modals />);
    const u = user();
    await u.click(button("Tune rules"));
    await settled();
    const drawer = screen.getByRole("dialog", { name: "Tune rules" });
    expect(drawer.className).toBe("pe-drawer");
    expect(drawer.dataset.side).toBe("right");
    expect(drawer.getAttribute("aria-modal")).toBe("true");
    expect(bySlot("drawer-backdrop")[0]!.className).toBe("pe-backdrop");
    // The slide is the SDK's: it drives `translate` on the content, so the face must not set it.
    expect(drawer.style.translate).not.toBe("");
    expect(screen.getByTestId("host").contains(document.querySelector("[data-subject]"))).toBe(
      true,
    );
    expect(topLayer).toEqual(["show:drawer-backdrop", "show:drawer-viewport"]);
    await u.keyboard("{Escape}");
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();

    await u.click(button("Tune rules"));
    await settled();
    await u.click(button("Close"));
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("tactile.css gives both modals a blurred scrim and an entry/exit that travels", () => {
    const css = readFileSync(join(import.meta.dirname, "../src/tactile/tactile.css"), "utf8");
    const rule = (selector: string) =>
      css.split(`\n${selector} {`)[1]?.split("}")[0] ?? `no rule for ${selector}`;
    expect(rule(".pe-backdrop")).toMatch(/backdrop-filter: blur\(/);
    expect(rule(".pe-backdrop")).toContain("var(--scrim)");
    const moving = ":is([data-starting-style], [data-ending-style])";
    expect(rule(`.pe-backdrop${moving}`)).toContain("opacity: 0");
    expect(rule(`  .pe-dialog${moving}`)).toMatch(/scale: 0\.\d+;\s+translate:/);
    expect(rule(`  .pe-drawer${moving}`)).toMatch(/scale: 0\.\d+/);
    // The drawer's slide is the SDK's inline `translate`; a face that set it would fight the drag.
    expect(rule(".pe-drawer")).not.toContain("translate");
  });
});

describe("Combobox", () => {
  const SYSTEMS = ["Supply", "Return", "Exhaust"];
  const FAMILIES = ["Round Duct", "Rectangular Duct"];
  function Filter(p: { onValue?: (value: string | null) => void }) {
    const [value, setValue] = useState<string | null>(null);
    return (
      <>
        <Combobox
          value={value}
          onValueChange={(next: string | null) => (setValue(next), p.onValue?.(next))}
          autoHighlight
        >
          <ComboboxField>
            <ComboboxInput aria-label="Filter rows" placeholder="Filter system or family" />
            <ComboboxClear aria-label="Clear filter">×</ComboboxClear>
            <ComboboxTrigger aria-label="Show filters">▾</ComboboxTrigger>
          </ComboboxField>
          <ComboboxContent sideOffset={6} align="start">
            <ComboboxEmpty>No system or family matches.</ComboboxEmpty>
            <ComboboxList>
              <ComboboxGroup>
                <ComboboxGroupLabel>Systems</ComboboxGroupLabel>
                {SYSTEMS.map((name) => (
                  <ComboboxItem key={name} value={`system:${name}`} label={name}>
                    {name}
                  </ComboboxItem>
                ))}
              </ComboboxGroup>
              <ComboboxGroup>
                <ComboboxGroupLabel>Families</ComboboxGroupLabel>
                {FAMILIES.map((name) => (
                  <ComboboxItem key={name} value={`family:${name}`} label={name}>
                    {name}
                  </ComboboxItem>
                ))}
              </ComboboxGroup>
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
        <output>{value ?? "none"}</output>
      </>
    );
  }
  const input = () => screen.getByRole<HTMLInputElement>("combobox");
  const shown = () => screen.queryAllByRole("option").map((option) => option.textContent);

  it("a press on the input opens the grouped list and it stays open through the press", async () => {
    render(<Filter />);
    expect(screen.queryByRole("listbox")).toBeNull();
    const u = user();
    await u.click(input());
    await settled();
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(shown()).toEqual([...SYSTEMS, ...FAMILIES]);
    expect(screen.getAllByRole("group").map((g) => g.getAttribute("aria-labelledby"))).toEqual(
      bySlot("combobox-group-label").map((label) => label.id),
    );
    // No light-dismiss race: the list is a manual popover the combobox opened once and never hid.
    const [content] = bySlot("combobox-content");
    expect(content!.getAttribute("popover")).toBe("manual");
    expect(content!.className).toBe("pe-float pe-float-list");
    expect(topLayer).toEqual(["show:combobox-content"]);
    // A second press on the already-open input changes nothing.
    await u.click(input());
    await settled();
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(topLayer).toEqual(["show:combobox-content"]);
  });

  it("the trigger button opens it too, and toggles it shut", async () => {
    render(<Filter />);
    const u = user();
    await u.click(button("Show filters"));
    await settled();
    expect(shown()).toHaveLength(5);
    expect(topLayer).toEqual(["show:combobox-content"]);
    await u.click(button("Show filters"));
    await settled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("typing filters across groups, Enter selects the highlight, Clear resets", async () => {
    const onValue = vi.fn();
    render(<Filter onValue={onValue} />);
    const u = user();
    await u.click(input());
    await u.keyboard("duct");
    await settled();
    expect(shown()).toEqual(FAMILIES);
    await u.clear(input());
    await u.keyboard("ret");
    await settled();
    expect(shown()).toEqual(["Return"]);
    expect(screen.getByRole("option", { name: "Return" }).hasAttribute("data-highlighted")).toBe(
      true,
    );
    await u.keyboard("{Enter}");
    await settled();
    expect(onValue).toHaveBeenLastCalledWith("system:Return");
    expect(document.querySelector("output")!.textContent).toBe("system:Return");
    expect(input().value).toBe("Return");
    expect(screen.queryByRole("listbox")).toBeNull();

    await u.click(button("Clear filter"));
    await settled();
    expect(onValue).toHaveBeenLastCalledWith(null);
    expect(input().value).toBe("");
  });

  it("a press on an option selects it; no match shows the empty line", async () => {
    const onValue = vi.fn();
    render(<Filter onValue={onValue} />);
    const u = user();
    await u.click(input());
    await settled();
    await u.click(screen.getByRole("option", { name: "Round Duct" }));
    await settled();
    expect(onValue).toHaveBeenLastCalledWith("family:Round Duct");

    await u.clear(input());
    await u.keyboard("zzz");
    await settled();
    expect(shown()).toEqual([]);
    expect(bySlot("combobox-empty")[0]!.textContent).toBe("No system or family matches.");
  });
});

describe("Cascading Menu", () => {
  const Actions = (p: { onAction: (value: string) => void }) => (
    <section data-testid="host">
      <Menu onAction={p.onAction}>
        <MenuTrigger>Actions</MenuTrigger>
        <MenuContent align="start">
          <MenuGroup>
            <MenuGroupLabel>Rules</MenuGroupLabel>
            <MenuItem value="recheck">Re-check all rules</MenuItem>
            <MenuItem value="clear-alarms">Clear alarms</MenuItem>
          </MenuGroup>
          <MenuSeparator />
          <MenuSub>
            <MenuSubTrigger>Assign system</MenuSubTrigger>
            <MenuSubContent>
              <MenuItem value="assign:Supply">Supply</MenuItem>
              <MenuItem value="assign:Return">Return</MenuItem>
            </MenuSubContent>
          </MenuSub>
        </MenuContent>
      </Menu>
    </section>
  );
  const items = () => screen.getAllByRole("menuitem").map((item) => item.textContent);
  const highlighted = () => document.activeElement?.textContent;

  it("opens with the tactile faces and reports a pressed item", async () => {
    const onAction = vi.fn();
    render(<Actions onAction={onAction} />);
    const u = user();
    await u.click(button("Actions"));
    await settled();
    const menu = screen.getByRole("menu");
    expect(menu.className).toBe("pe-float pe-menu");
    expect(items()).toEqual(["Re-check all rules", "Clear alarms", "Assign system"]);
    expect(screen.getByRole("menuitem", { name: "Assign system" }).className).toBe(
      "pe-option pe-option-sub",
    );
    expect(bySlot("menu-separator")[0]!.className).toBe("pe-menu-separator");
    await u.click(screen.getByRole("menuitem", { name: "Clear alarms" }));
    await settled();
    expect(onAction.mock.calls.map(([value]) => value)).toEqual(["clear-alarms"]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("the keyboard walks into the submenu and back out one level at a time", async () => {
    const onAction = vi.fn();
    render(<Actions onAction={onAction} />);
    const u = user();
    await u.click(button("Actions"));
    await settled();
    await u.keyboard("{End}");
    await settled();
    expect(highlighted()).toBe("Assign system");
    await u.keyboard("{ArrowRight}");
    await settled();
    const [root, sub] = screen.getAllByRole("menu");
    expect(
      within(sub!)
        .getAllByRole("menuitem")
        .map((i) => i.textContent),
    ).toEqual(["Supply", "Return"]);
    // The submenu is nested in its parent menu's DOM, itself inside the host: no portal.
    expect(root!.contains(sub!)).toBe(true);
    expect(screen.getByTestId("host").contains(sub!)).toBe(true);
    expect(sub!.className).toBe("pe-float pe-menu");
    expect(highlighted()).toBe("Supply");

    await u.keyboard("{ArrowLeft}");
    await settled();
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(highlighted()).toBe("Assign system");

    await u.keyboard("{ArrowRight}");
    await settled();
    await u.keyboard("{ArrowDown}{Enter}");
    await settled();
    expect(onAction.mock.calls.map(([value]) => value)).toEqual(["assign:Return"]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("resting the pointer on the submenu trigger opens it; Escape closes innermost first", async () => {
    render(<Actions onAction={() => {}} />);
    const u = user();
    await u.click(button("Actions"));
    await settled();
    await u.hover(screen.getByRole("menuitem", { name: "Assign system" }));
    await act(() => new Promise((done) => setTimeout(done, 400)));
    await settled();
    expect(screen.getAllByRole("menu")).toHaveLength(2);
    expect(screen.getByRole("menuitem", { name: "Assign system" }).hasAttribute("data-open")).toBe(
      true,
    );
    await u.keyboard("{Escape}");
    await settled();
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    await u.keyboard("{Escape}");
    await settled();
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("Slider", () => {
  function Band(p: { onCommit?: (value: readonly number[]) => void }) {
    const [band, setBand] = useState<readonly number[]>([600, 1400]);
    return (
      <>
        <Slider
          label="Velocity band"
          thumbLabels={["Minimum velocity", "Maximum velocity"]}
          value={band}
          onValueChange={setBand}
          onValueCommit={p.onCommit}
          min={200}
          max={2400}
          step={25}
          minStepsBetweenThumbs={4}
        />
        <output>{band.join("–")}</output>
      </>
    );
  }
  const read = () => document.querySelector("output")!.textContent;
  const thumb = (name: string) => screen.getByRole<HTMLInputElement>("slider", { name });

  it("a range draws two named thumbs and a fill between them", () => {
    render(<Band />);
    expect(screen.getByRole("group", { name: "Velocity band" }).className).toBe("pe-slider");
    expect(
      screen
        .getAllByRole<HTMLInputElement>("slider")
        .map((t) => [t.getAttribute("aria-label"), t.value]),
    ).toEqual([
      ["Minimum velocity", "600"],
      ["Maximum velocity", "1400"],
    ]);
    const [fill] = bySlot("slider-indicator");
    expect(fill!.className).toBe("pe-slider-fill");
    expect(fill!.style.insetInlineStart).toBe("18.1818%");
    expect(bySlot("slider-thumb").map((t) => t.className)).toEqual([
      "pe-slider-thumb",
      "pe-slider-thumb",
    ]);
  });

  it("keyboard steps move one thumb, commit, and keep the gap between thumbs", async () => {
    const onCommit = vi.fn();
    render(<Band onCommit={onCommit} />);
    const u = user();
    thumb("Minimum velocity").focus();
    await u.keyboard("{ArrowRight}{ArrowRight}");
    expect(read()).toBe("650–1400");
    expect(onCommit).toHaveBeenLastCalledWith([650, 1400]);
    await u.keyboard("{ArrowLeft}");
    expect(read()).toBe("625–1400");
    thumb("Maximum velocity").focus();
    await u.keyboard("{End}");
    expect(read()).toBe("625–2400");
    // Home on the upper thumb stops four steps (100) above the lower one.
    await u.keyboard("{Home}");
    expect(read()).toBe("625–725");
    thumb("Minimum velocity").focus();
    await u.keyboard("{Home}");
    expect(read()).toBe("200–725");
  });

  it("dragging on the track moves the nearest thumb and commits once on release", async () => {
    const onCommit = vi.fn();
    render(<Band onCommit={onCommit} />);
    const [control] = bySlot("slider-control");
    const [track] = bySlot("slider-track");
    const box = { left: 0, top: 0, width: 220, height: 20, right: 220, bottom: 20, x: 0, y: 0 };
    for (const el of [control!, track!]) el.getBoundingClientRect = () => box as DOMRect;
    const at = (clientX: number) => ({ clientX, clientY: 10, pointerId: 1, button: 0, buttons: 1 });
    // 220px spans 200..2400, so 10 units per px: x=150 is 1700, nearest the upper thumb.
    fireEvent.pointerDown(control!, at(150));
    expect(read()).toBe("600–1700");
    expect(bySlot("slider-thumb")[1]!.hasAttribute("data-dragging")).toBe(true);
    // Moves are applied once per frame.
    fireEvent.pointerMove(document, at(180));
    await settled();
    expect(read()).toBe("600–2000");
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.pointerUp(document, at(180));
    await settled();
    expect(onCommit.mock.calls.map(([value]) => value)).toEqual([[600, 2000]]);
    expect(bySlot("slider-thumb")[1]!.hasAttribute("data-dragging")).toBe(false);
  });

  it("a number draws a single thumb named by the control", async () => {
    function Single() {
      const [value, setValue] = useState(40);
      return (
        <>
          <Slider label="Opacity" value={value} onValueChange={setValue} />
          <output>{value}</output>
        </>
      );
    }
    render(<Single />);
    const only = screen.getByRole("slider", { name: "Opacity" });
    expect(screen.getAllByRole("slider")).toEqual([only]);
    only.focus();
    await user().keyboard("{ArrowRight}{ArrowRight}{ArrowLeft}");
    expect(read()).toBe("41");
  });

  it("holds no state: an owner that ignores the change keeps its value on screen", async () => {
    const onValueChange = vi.fn();
    render(<Slider label="Fixed" value={[10, 20]} onValueChange={onValueChange} />);
    thumb("Fixed minimum").focus();
    await user().keyboard("{ArrowRight}");
    expect(onValueChange).toHaveBeenCalledWith([11, 20]);
    expect(thumb("Fixed minimum").value).toBe("10");
  });
});

describe("Sortable", () => {
  const RULES: Record<string, string> = {
    velocity: "Velocity within band",
    friction: "Friction below limit",
    aspect: "Aspect ratio under 4",
    noise: "Noise under NC 35",
  };
  function Priority(p: { onOrder?: (order: string[]) => void; frozen?: boolean }) {
    const [order, setOrder] = useState(Object.keys(RULES));
    return (
      <Sortable
        label="Rule priority"
        value={order}
        onValueChange={(next) => (p.onOrder?.(next), p.frozen || setOrder(next))}
      >
        {(id, index) => (
          <>
            <span>{RULES[id]}</span>
            <b>{index + 1}</b>
          </>
        )}
      </Sortable>
    );
  }
  const rows = () => screen.getAllByRole("option");
  const order = () =>
    rows().map((row) => row.querySelector("span:not([aria-hidden])")!.textContent);
  const ids = (names: string) => names.split(" ").map((id) => RULES[id]);

  it("is a labelled sortable listbox with one roving Tab stop", async () => {
    render(<Priority />);
    const list = screen.getByRole("listbox", { name: "Rule priority" });
    expect(list.tagName).toBe("UL");
    expect(list.className).toBe("pe-sortable");
    expect(list.getAttribute("aria-roledescription")).toBe("sortable list");
    expect(rows().map((row) => [row.tagName, row.className, row.tabIndex])).toEqual([
      ["LI", "pe-sortable-row", 0],
      ["LI", "pe-sortable-row", -1],
      ["LI", "pe-sortable-row", -1],
      ["LI", "pe-sortable-row", -1],
    ]);
    const u = user();
    await u.tab();
    expect(document.activeElement).toBe(rows()[0]);
    await u.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(rows()[2]);
    expect(rows().map((row) => row.tabIndex)).toEqual([-1, -1, 0, -1]);
    // Arrows alone only move focus.
    expect(order()).toEqual(ids("velocity friction aspect noise"));
  });

  it("keyboard: Space picks up, arrows move a draft, Space drops with one callback", async () => {
    const onOrder = vi.fn();
    render(<Priority onOrder={onOrder} />);
    const u = user();
    await u.tab();
    await u.keyboard("[Space]");
    expect(rows()[0]!.getAttribute("aria-selected")).toBe("true");
    expect(rows()[0]!.hasAttribute("data-moving")).toBe(true);
    await u.keyboard("{ArrowDown}{ArrowDown}");
    await settled();
    expect(order()).toEqual(ids("friction aspect velocity noise"));
    expect(rows().map((row) => row.querySelector("b")!.textContent)).toEqual(["1", "2", "3", "4"]);
    expect(onOrder).not.toHaveBeenCalled();
    await u.keyboard("[Space]");
    await settled();
    expect(onOrder.mock.calls).toEqual([[["friction", "aspect", "velocity", "noise"]]]);
    expect(order()).toEqual(ids("friction aspect velocity noise"));
    // Focus stays on the row that moved, now third, and it is no longer picked up.
    expect(document.activeElement).toBe(rows()[2]);
    expect(rows()[2]!.getAttribute("aria-selected")).toBe("false");
  });

  it("keyboard: End moves to the end, Escape puts the row back with no callback", async () => {
    const onOrder = vi.fn();
    render(<Priority onOrder={onOrder} />);
    const u = user();
    await u.tab();
    await u.keyboard("{Enter}{End}");
    await settled();
    expect(order()).toEqual(ids("friction aspect noise velocity"));
    await u.keyboard("{Escape}");
    await settled();
    expect(order()).toEqual(ids("velocity friction aspect noise"));
    expect(onOrder).not.toHaveBeenCalled();
    expect(rows().some((row) => row.hasAttribute("data-moving"))).toBe(false);
  });

  it("the order is the owner's: a refused move falls back to the value it kept", async () => {
    const onOrder = vi.fn();
    render(<Priority onOrder={onOrder} frozen />);
    const u = user();
    await u.tab();
    await u.keyboard("[Space]{ArrowDown}[Space]");
    await settled();
    expect(onOrder).toHaveBeenCalledTimes(1);
    expect(order()).toEqual(ids("velocity friction aspect noise"));
  });

  it("pointer: a drag lifts the row, displaces the others once, and drops with one callback", async () => {
    const onOrder = vi.fn();
    render(<Priority onOrder={onOrder} />);
    // jsdom has no layout: give each row a 30px box at its current place in the list.
    const proto = HTMLLIElement.prototype;
    const real = proto.getBoundingClientRect;
    proto.getBoundingClientRect = function () {
      const top = [...this.parentElement!.children].indexOf(this) * 30;
      return {
        left: 0,
        right: 200,
        width: 200,
        x: 0,
        top,
        y: top,
        height: 30,
        bottom: top + 30,
      } as DOMRect;
    };
    try {
      const dragged = rows()[0]!;
      const at = (clientY: number) => ({
        clientX: 20,
        clientY,
        pointerId: 1,
        button: 0,
        buttons: 1,
      });
      fireEvent.pointerDown(dragged, at(15));
      // Under the 3px threshold a press is still a press.
      fireEvent.pointerMove(document, at(17));
      expect(dragged.hasAttribute("data-dragging")).toBe(false);
      // Past the middle of the second row (45) and then the third (75).
      fireEvent.pointerMove(document, at(50));
      await settled();
      expect(dragged.hasAttribute("data-dragging")).toBe(true);
      expect(order()).toEqual(ids("friction velocity aspect noise"));
      fireEvent.pointerMove(document, at(80));
      await settled();
      expect(order()).toEqual(ids("friction aspect velocity noise"));
      // One displacement: each rule appears exactly once while the draft is live.
      expect(new Set(order()).size).toBe(4);
      expect(onOrder).not.toHaveBeenCalled();
      fireEvent.pointerUp(document, at(80));
      await settled();
      expect(onOrder.mock.calls).toEqual([[["friction", "aspect", "velocity", "noise"]]]);
      expect(order()).toEqual(ids("friction aspect velocity noise"));
      expect(rows().some((row) => row.hasAttribute("data-dragging"))).toBe(false);
      expect(dragged.style.getPropertyValue("--drag-y")).toBe("");
    } finally {
      proto.getBoundingClientRect = real;
    }
  });
});

describe("the facade's boundary", () => {
  const dir = join(import.meta.dirname, "../src/tactile");
  const sources = readdirSync(dir)
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => [name, readFileSync(join(dir, name), "utf8")] as const);

  it("exports the six control families and nothing that writes history", () => {
    const names = Object.keys(tactile);
    for (const name of ["Popover", "Dialog", "Drawer", "Combobox", "Menu", "MenuSub", "Slider"])
      expect(names).toContain(name);
    expect(names).toContain("Sortable");
    expect(names.filter((name) => /history|undo|redo/i.test(name))).toEqual([]);
  });

  it("no tactile source imports the SDK's client-side history plane or a portal", () => {
    for (const [name, text] of sources) {
      const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
      expect(code, name).not.toMatch(/createHistory|@ui-sdk\/(core|react)\/history/);
      expect(code, name).not.toMatch(/createPortal|\bcontainer=/);
    }
  });
});
