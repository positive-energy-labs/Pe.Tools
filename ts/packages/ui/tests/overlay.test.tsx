/**
 * overlay U1–U6 (src/overlay/SPEC.md). jsdom has no top layer, anchor positioning, interest
 * invokers, showPopover or :popover-open matching, so these prove wiring only; the browser drive
 * proves behavior. U6's "true" half needs a real top layer and lives in the drive.
 */
import { cleanup, render } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as overlay from "../src/overlay/index.tsx";
import { Floater, Hint, HintHost, Subject, overlayOpen, useHint } from "../src/overlay/index.tsx";
import { Dialog, Popover } from "../src/overlay/popover.tsx";

// Node 26 defines a global `localStorage` that shadows jsdom's; bind the page's own storage.
const { localStorage } = (globalThis as unknown as { jsdom: { window: Window } }).jsdom.window;
vi.stubGlobal("localStorage", localStorage);

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.stubGlobal("localStorage", localStorage);
});

describe("single owner (ADR 0070)", () => {
  it("@pe/ui/overlay does not export Popover or Dialog (owned by @pe/ui/tactile)", () => {
    expect("Popover" in overlay).toBe(false);
    expect("Dialog" in overlay).toBe(false);
  });
});

const pop = () => (
  <Popover label="Row" trigger={(t) => <button {...t}>open</button>}>
    <p>body</p>
  </Popover>
);

describe("U1 internal Popover renders inline", () => {
  it("puts [popover=auto] right after its trigger with a matching commandfor", () => {
    const { container } = render(pop());
    const trigger = container.querySelector("button")!;
    const body = trigger.nextElementSibling!;
    expect(body.getAttribute("popover")).toBe("auto");
    expect(trigger.getAttribute("commandfor")).toBe(body.id);
    expect(trigger.getAttribute("command")).toBe("toggle-popover");
  });
  it("takes a caller id, so code can open and close it by id like Dialog", () => {
    const { container } = render(
      <Popover id="row-menu" label="Row" trigger={(t) => <button {...t}>open</button>}>
        body
      </Popover>,
    );
    expect(container.querySelector("button")!.getAttribute("commandfor")).toBe("row-menu");
    expect(container.querySelector("[popover]")!.id).toBe("row-menu");
  });
});

describe("U2 Subject names the anchor its popovers use", () => {
  it("puts one anchor-name on its child and the same position-anchor on a popover inside", () => {
    // jsdom drops unknown style properties, so read React's serialized markup instead.
    const html = renderToStaticMarkup(
      <Subject>
        <li style={{ color: "red" }}>
          {pop()}
          <Hint text="row" trigger={(t) => <button {...t}>hint</button>} />
        </li>
      </Subject>,
    );
    const anchor = /anchor-name:(--[\w-]+)/.exec(html.slice(0, html.indexOf(">")))![1];
    expect(html).toContain("color:red");
    expect(html).toContain(`position-anchor:${anchor}`);
    expect(html).toContain("position-area:inline-end span-block-end");
    expect(html).toContain('popover="hint"');
  });
});

describe("U3 still pointer", () => {
  const interest = () => {
    const hint = document.body.appendChild(document.createElement("span"));
    const e = Object.assign(new Event("interest", { cancelable: true }), { source: hint });
    hint.dispatchEvent(e);
    return e.defaultPrevented;
  };
  const move = (movementX: number) =>
    document.body.dispatchEvent(
      Object.assign(new Event("pointermove"), { movementX, movementY: 0 }),
    );
  it("cancels interest after a press until the pointer really moves", () => {
    render(<HintHost />);
    document.body.dispatchEvent(new Event("pointerdown"));
    move(0);
    expect(interest()).toBe(true);
    move(1);
    expect(interest()).toBe(false);
  });
});

class Catch extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError = (error: Error) => ({ error });
  render = () => this.state.error?.message ?? this.props.children;
}

describe("U3b useHint", () => {
  it("gives the mark an accessible description with the hint text", () => {
    expect(useHint("north")).toMatchObject({ "data-hint": "north", "aria-description": "north" });
  });
});

describe("U4 internal Dialog never lives inside a popover", () => {
  it("throws in dev when rendered inside [popover]", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(
      <Catch>
        <div popover="auto">
          <Dialog id="d" heading="Delete">
            body
          </Dialog>
        </div>
      </Catch>,
    );
    expect(container.textContent).toContain("Dialog #d renders inside a [popover]");
  });
  it("does not throw at pane level", () => {
    const { container } = render(
      <Catch>
        <Dialog id="d" heading="Delete">
          body
        </Dialog>
      </Catch>,
    );
    expect(container.querySelector("dialog#d")).not.toBeNull();
  });
});

describe("U5 Floater grip and persisted size", () => {
  const resize = { key: "route/pane/globe", min: [120, 80], max: [600, 400] } as {
    key: string;
    min: [number, number];
    max: [number, number];
  };
  const grip = (corner: "tl" | "tr" | "bl" | "br") => {
    const { container } = render(
      <Floater corner={corner} label="Globe" resize={resize}>
        g
      </Floater>,
    );
    return container.querySelector<HTMLElement>("span")!.style;
  };
  it.each([
    ["tl", "bottom", "right"],
    ["tr", "bottom", "left"],
    ["bl", "top", "right"],
    ["br", "top", "left"],
  ] as const)("a %s floater has its grip at the %s %s corner", (corner, block, inline) => {
    const style = grip(corner);
    expect([style[block], style[inline]]).toEqual(["0px", "0px"]);
    const other = { top: "bottom", bottom: "top", left: "right", right: "left" } as const;
    expect([style[other[block]], style[other[inline]]]).toEqual(["", ""]);
  });
  it("draws the grip with the unfolded body only, never on the folded popover", () => {
    const { container } = render(
      <Floater corner="tr" label="Globe" resize={resize}>
        g
      </Floater>,
    );
    const body = container.querySelector<HTMLElement>("[popover]")!;
    const grip = container.querySelector<HTMLElement>("span")!;
    // Unfolded: the body is drawn in place and the grip is in it.
    expect(grip.parentElement).toBe(body);
    // Folded at rest: the field's fold query hides the body, and the grip with it.
    expect(body.className).toMatch(/\[@container_field_[^\s]*\]:not-open:hidden/);
    // Folded and opened by its button: the body is a popover, and the grip is hidden in it.
    expect(grip.className.split(" ")).toContain("[:popover-open>&]:hidden");
  });
  it("renders no grip without resize", () => {
    const { container } = render(
      <Floater corner="br" label="Keys">
        k
      </Floater>,
    );
    expect(container.querySelector("span")).toBeNull();
  });
  it("reads a stored size back under its key, capped at max", () => {
    localStorage.setItem(resize.key, "[300,900]");
    const { container } = render(
      <Floater corner="br" label="Globe" resize={resize}>
        g
      </Floater>,
    );
    const style = container.querySelector<HTMLElement>("div")!.style;
    expect([style.getPropertyValue("--w"), style.getPropertyValue("--h")]).toEqual([
      "300px",
      "400px",
    ]);
  });
  it("renders the default size when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const { container } = render(
      <Floater corner="br" label="Globe" resize={resize}>
        g
      </Floater>,
    );
    const style = container.querySelector<HTMLElement>("div")!.style;
    expect(style.getPropertyValue("--w")).toBe("");
    expect(style.getPropertyValue("--min-w")).toBe("120px");
  });
});

describe("U6 overlayOpen", () => {
  it("is false with only a manual (floater-style) popover or a closed body present", () => {
    render(
      <>
        <div popover="manual" />
        <Floater corner="tl" label="Legend">
          l
        </Floater>
      </>,
    );
    expect(overlayOpen()).toBe(false);
  });
});
