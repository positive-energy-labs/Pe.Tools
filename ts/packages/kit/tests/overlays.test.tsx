// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../src/components/lang/dialog";
import { Floater, PANE_OBSTACLES } from "../src/components/lang/floater";
import {
  activeOverlay,
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  sideAwayFrom,
  SubjectBox,
  SubjectPopoverContent,
  usePopoverSide,
} from "../src/components/lang/popover";
import { SvgTip, TooltipHint, TooltipProvider } from "../src/components/lang/tooltip";
import { writeTheme } from "../src/theme";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function installDomMocks() {
  const openPopovers = new Set<HTMLElement>();
  if (!("showPopover" in HTMLElement.prototype)) {
    Object.defineProperty(HTMLElement.prototype, "showPopover", {
      configurable: true,
      value(this: HTMLElement) {
        if (openPopovers.has(this)) return;
        openPopovers.add(this);
        this.setAttribute("data-jsdom-popover-open", "");
        const ev = new Event("toggle");
        Object.defineProperty(ev, "newState", { value: "open" });
        this.dispatchEvent(ev);
      },
    });
    Object.defineProperty(HTMLElement.prototype, "hidePopover", {
      configurable: true,
      value(this: HTMLElement) {
        if (!openPopovers.has(this)) return;
        openPopovers.delete(this);
        this.removeAttribute("data-jsdom-popover-open");
        const ev = new Event("toggle");
        Object.defineProperty(ev, "newState", { value: "closed" });
        this.dispatchEvent(ev);
      },
    });
    const origMatches = Element.prototype.matches;
    Element.prototype.matches = function (this: Element, selector: string) {
      if (selector === ":popover-open") return this.hasAttribute("data-jsdom-popover-open");
      try {
        return origMatches.call(this, selector);
      } catch {
        return false;
      }
    } as typeof Element.prototype.matches;
  }
  if (!("showModal" in HTMLDialogElement.prototype)) {
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    });
    Object.defineProperty(HTMLDialogElement.prototype, "close", {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.removeAttribute("open");
        this.dispatchEvent(new Event("close"));
      },
    });
  }
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

let host: HTMLDivElement;
let root: Root;

function mount(node: ReactNode) {
  act(() => root.render(node));
  return host;
}

beforeEach(() => {
  installDomMocks();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const rect = (x: number, y: number, w: number, h: number) =>
  ({
    left: x,
    top: y,
    right: x + w,
    bottom: y + h,
    width: w,
    height: h,
    x,
    y,
    toJSON: () => ({}),
  }) as DOMRect;

describe("sideAwayFrom (I5)", () => {
  it("picks the separated half-plane away from the subject", () => {
    const subject = rect(100, 100, 200, 200);
    expect(sideAwayFrom(rect(150, 320, 40, 24), subject)).toEqual({ side: "bottom", clearance: 0 });
    expect(sideAwayFrom(rect(150, 50, 40, 24), subject)).toEqual({ side: "top", clearance: 0 });
    expect(sideAwayFrom(rect(320, 150, 40, 24), subject)).toEqual({ side: "right", clearance: 0 });
    expect(sideAwayFrom(rect(40, 150, 40, 24), subject)).toEqual({ side: "left", clearance: 0 });
  });

  it("picks the center-vector side with positive clearance when overlapping the subject", () => {
    const subject = rect(100, 100, 200, 200);
    expect(sideAwayFrom(rect(180, 110, 40, 20), subject)).toEqual({ side: "top", clearance: 10 });
  });
});

describe("Popover", () => {
  it("uses native popover='auto' by default, tracks activeOverlay, and wires PopoverTitle", () => {
    function SideProbe() {
      return <span data-testid="side">{usePopoverSide()}</span>;
    }
    mount(
      <Popover>
        <PopoverTrigger>Open</PopoverTrigger>
        <PopoverContent facing>
          <PopoverTitle>Settings</PopoverTitle>
          <SideProbe />
        </PopoverContent>
      </Popover>,
    );
    expect(activeOverlay()).toBeNull();
    act(() => host.querySelector("button")!.click());
    const popup = host.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
    expect(popup).toBeTruthy();
    expect(popup.getAttribute("popover")).toBe("auto");
    expect(popup.getAttribute("data-surface")).toBe("artifact");
    expect(popup.hasAttribute("data-facing")).toBe(true);
    expect(popup.getAttribute("aria-labelledby")).toBe(host.querySelector("h2")!.id);
    expect(host.querySelector('[data-testid="side"]')!.textContent).toBe("bottom");
    expect(activeOverlay()?.popup).toBe(popup);
  });

  it("uses popover='manual' when replaceOnSiblingOpen={false} and respects SubjectBox", () => {
    const anchorEl = document.body.appendChild(document.createElement("button"));
    anchorEl.getBoundingClientRect = () => rect(150, 40, 40, 24);
    mount(
      <SubjectBox box={rect(100, 100, 200, 200)}>
        <Popover open replaceOnSiblingOpen={false}>
          <SubjectPopoverContent anchor={anchorEl}>Cleared</SubjectPopoverContent>
        </Popover>
      </SubjectBox>,
    );
    const popup = host.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
    expect(popup.getAttribute("popover")).toBe("manual");
    expect(popup.getAttribute("data-side")).toBe("top");
    anchorEl.remove();
  });

  it("Escape yields to expanded combobox and closes manual popover otherwise", () => {
    const onOpenChange = vi.fn();
    mount(
      <Popover open replaceOnSiblingOpen={false} onOpenChange={onOpenChange}>
        <PopoverContent>
          <input role="combobox" aria-expanded="true" />
        </PopoverContent>
      </Popover>,
    );
    const combo = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    act(() => {
      combo.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onOpenChange).not.toHaveBeenCalled();

    combo.setAttribute("aria-expanded", "false");
    act(() => {
      combo.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onOpenChange).toHaveBeenCalledWith(
      false,
      expect.objectContaining({ reason: "escape-key" }),
    );
  });
});

describe("HoverCard", () => {
  it("pins open when clicked after hover-open, and closes on second click", () => {
    vi.useFakeTimers();
    mount(
      <HoverCard>
        <HoverCardTrigger delay={100}>Chip</HoverCardTrigger>
        <HoverCardContent>Details</HoverCardContent>
      </HoverCard>,
    );
    const trigger = host.querySelector("button")!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("pointerenter", { bubbles: false }));
      vi.advanceTimersByTime(100);
    });
    expect(host.querySelector('[data-slot="hover-card-content"]')).toBeTruthy();

    act(() => trigger.click());
    expect(host.querySelector('[data-slot="hover-card-content"]')).toBeTruthy();

    act(() => trigger.click());
    expect(host.querySelector('[data-slot="hover-card-content"]')).toBeNull();
  });
});

describe("TooltipHint & SvgTip", () => {
  it("element mode adds aria-description with zero wrapper DOM and warm-up handoff works", () => {
    vi.useFakeTimers();
    mount(
      <TooltipProvider delay={350}>
        <div data-testid="parent">
          <TooltipHint content="First tip">
            <button type="button">A</button>
          </TooltipHint>
          <TooltipHint content="Second tip">
            <button type="button">B</button>
          </TooltipHint>
          <TooltipHint content={null}>
            <button type="button">Plain</button>
          </TooltipHint>
        </div>
      </TooltipProvider>,
    );
    const parent = host.querySelector('[data-testid="parent"]')!;
    expect(parent.children).toHaveLength(3);
    const [a, b, plain] = [...parent.querySelectorAll("button")];
    expect(a!.getAttribute("aria-description")).toBe("First tip");
    expect(plain!.hasAttribute("aria-description")).toBe(false);

    act(() => {
      a!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      vi.advanceTimersByTime(350);
    });
    expect(host.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe("First tip");

    act(() => {
      b!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    });
    expect(host.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe("Second tip");
  });

  it("toggletip mode renders ? button with popovertargetaction='show' and popover='hint'", () => {
    mount(<TooltipHint>Helpful explanation</TooltipHint>);
    const btn = host.querySelector<HTMLButtonElement>('button[aria-label="What is this?"]')!;
    const id = btn.getAttribute("popovertarget");
    expect(id).toBeTruthy();
    expect(btn.getAttribute("popovertargetaction")).toBe("show");
    const tip = document.getElementById(id!)!;
    expect(tip.getAttribute("popover")).toBe("hint");
    expect(tip.getAttribute("role")).toBe("tooltip");
  });

  it("SvgTip decorates parent SVGElement and restores prior attributes on unmount", () => {
    mount(
      <svg>
        <rect>
          <SvgTip content="Duct elbow" />
        </rect>
      </svg>,
    );
    const rectEl = host.querySelector("rect")!;
    expect(rectEl.hasAttribute("data-svg-tip")).toBe(true);
    expect(rectEl.getAttribute("tabindex")).toBe("0");
    expect(rectEl.getAttribute("aria-description")).toBe("Duct elbow");
    expect(rectEl.getAttribute("data-reach")).toBe("rest");
    expect(rectEl.querySelector("div")).toBeNull();
    act(() => root.unmount());
    expect(rectEl.hasAttribute("data-svg-tip")).toBe(false);
    expect(rectEl.hasAttribute("tabindex")).toBe(false);
    root = createRoot(host);
  });
});

describe("Dialog", () => {
  it("renders native <dialog closedby='any'> with aria-labelledby and no redundant role/aria-modal", () => {
    const onOpenChange = vi.fn();
    mount(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirm</DialogTitle>
          </DialogHeader>
          <p>Body</p>
        </DialogContent>
      </Dialog>,
    );
    const dialog = host.querySelector<HTMLDialogElement>('dialog[data-slot="dialog-content"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute("closedby")).toBe("any");
    expect(dialog.hasAttribute("role")).toBe(false);
    expect(dialog.hasAttribute("aria-modal")).toBe(false);
    expect(dialog.getAttribute("aria-labelledby")).toBe(host.querySelector("h1")!.id);

    act(() => host.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("maps disablePointerDismissal to closedby='closerequest' and supports hidden DialogTitle", () => {
    mount(
      <Dialog open disablePointerDismissal>
        <DialogContent showCloseButton={false}>
          <DialogTitle hidden>Hidden title</DialogTitle>
        </DialogContent>
      </Dialog>,
    );
    const dialog = host.querySelector<HTMLDialogElement>('dialog[data-slot="dialog-content"]')!;
    expect(dialog.getAttribute("closedby")).toBe("closerequest");
    expect(host.querySelector("h1")!.className).toContain("sr-only");
  });
});

describe("Floater", () => {
  it("exports PANE_OBSTACLES and renders region, grip, and picture resize handle", () => {
    expect(PANE_OBSTACLES).toContain("[data-slot='pane-legend']");
    mount(
      <div data-slot="pane-field">
        <Floater
          spec={{
            key: "globe",
            kind: "picture",
            label: "Globe",
            place: "tr",
            open: true,
            render: () => <span>Mini</span>,
          }}
        />
      </div>,
    );
    const region = host.querySelector<HTMLElement>('[role="region"][aria-label="Globe"]')!;
    expect(region.getAttribute("data-slot")).toBe("floater");
    expect(region.getAttribute("data-floater")).toBe("globe");
    expect(region.getAttribute("data-floater-kind")).toBe("picture");
    expect(region.getAttribute("data-corner")).toBe("tr");
    expect(region.querySelector('[data-slot="floater-grip"]')).toBeTruthy();
    expect(region.querySelector('[data-slot="floater-resize"]')).toBeTruthy();
  });

  it("shifts clear of an obstacle without synchronous self-recursion", () => {
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const rect = (top: number, bottom: number, left = 0, right = 120): DOMRect =>
      ({
        top,
        bottom,
        left,
        right,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    mount(
      <div data-slot="pane-field">
        <div data-slot="pane-legend">Legend</div>
        <Floater
          spec={{
            key: "readout",
            kind: "legend",
            label: "Readout",
            place: "tr",
            open: true,
            render: () => <span>Body</span>,
          }}
        />
      </div>,
    );
    const field = host.querySelector<HTMLElement>('[data-slot="pane-field"]')!;
    const obstacle = host.querySelector<HTMLElement>('[data-slot="pane-legend"]')!;
    const floater = host.querySelector<HTMLElement>('[data-slot="floater"]')!;
    vi.spyOn(field, "getBoundingClientRect").mockReturnValue(rect(0, 400, 0, 400));
    vi.spyOn(obstacle, "getBoundingClientRect").mockReturnValue(rect(10, 60, 200, 380));
    vi.spyOn(floater, "getBoundingClientRect").mockReturnValue(rect(20, 80, 220, 380));
    act(() => {
      field.dispatchEvent(new CustomEvent("pe:floater-moved"));
    });
    expect(floater.style.transform).toMatch(/^translateY\(\d+px\)$/);
    raf.mockRestore();
  });
});

describe("Theme", () => {
  it("clears inline color-scheme so meta color-scheme governs live switches", () => {
    document.documentElement.style.colorScheme = "light";
    writeTheme("dark");
    expect(document.documentElement.style.colorScheme).toBe("");
    expect(document.head.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content).toBe(
      "dark",
    );
    writeTheme("auto");
    expect(document.head.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content).toBe(
      "light dark",
    );
  });
});
