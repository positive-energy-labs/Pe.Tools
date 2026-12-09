// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { PaneFloorBoundary, PaneSplit, type PaneSide } from "../src/components/lang/pane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ResizeCallback = (entries: ResizeObserverEntry[]) => void;
const observerInstances: { target: Element; cb: ResizeCallback }[] = [];

globalThis.ResizeObserver = class {
  private cb: ResizeCallback;
  constructor(cb: ResizeCallback) {
    this.cb = cb;
  }
  observe(target: Element) {
    observerInstances.push({ target, cb: this.cb });
  }
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

function emitResize(target: Element, width: number, height: number) {
  for (const inst of observerInstances) {
    if (inst.target === target) {
      inst.cb([
        { target, contentRect: { width, height } as DOMRectReadOnly } as ResizeObserverEntry,
      ]);
    }
  }
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  observerInstances.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("PaneSplit", () => {
  it("clamps keyboard arrow steps, resets on Home and double-click, and folds below collapseBelow", () => {
    const onSizeChange = vi.fn();
    const onCollapsedChange = vi.fn();

    function Harness() {
      const [size, setSize] = useState(240);
      const [collapsed, setCollapsed] = useState<PaneSide | null>(null);
      return (
        <PaneSplit
          id="main"
          axis="horizontal"
          start={<div>start</div>}
          end={<div>end</div>}
          resize={{
            target: "start",
            defaultSize: 240,
            size,
            onSizeChange: (next) => {
              onSizeChange(next);
              setSize(next);
            },
            minSize: 220,
            maxSize: 260,
            collapse: {
              collapsed,
              onCollapsedChange: (side) => {
                onCollapsedChange(side);
                setCollapsed(side);
              },
              start: { title: "Navigation", collapseBelow: 215 },
            },
          }}
        />
      );
    }

    act(() => root.render(<Harness />));
    const sep = container.querySelector<HTMLElement>("[role='separator']")!;
    expect(sep).toBeTruthy();

    // ArrowRight steps +16 (240 -> 256), then clamps at maxSize 260.
    act(() => {
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(onSizeChange).toHaveBeenLastCalledWith(256);
    act(() => {
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(onSizeChange).toHaveBeenLastCalledWith(260);

    // Home resets to defaultSize 240.
    act(() => {
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(onSizeChange).toHaveBeenLastCalledWith(240);

    // ArrowRight then double-click resets to 240.
    act(() => {
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(onSizeChange).toHaveBeenLastCalledWith(256);
    act(() => {
      sep.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(onSizeChange).toHaveBeenLastCalledWith(240);

    // Step down: 240 -> 224 -> 208 (< collapseBelow 215) folds start.
    act(() => {
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(onSizeChange).toHaveBeenLastCalledWith(224);
    act(() => {
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(onCollapsedChange).toHaveBeenLastCalledWith("start");
    expect(
      container.querySelector("[data-slot='pane-split']")?.getAttribute("data-pane-folded"),
    ).toBe("start");
    expect(container.querySelector("[data-slot='pane-lip']")).toBeTruthy();
  });

  it("honors solved mode, floor, and folded override", () => {
    act(() => {
      root.render(
        <PaneSplit
          id="solved-split"
          axis="horizontal"
          start={<div>a</div>}
          end={<div>b</div>}
          resize={{ target: "start", defaultSize: 240, minSize: 200 }}
          solved={{ mode: "stack", floor: 300, folded: null }}
        />,
      );
    });

    const split = container.querySelector<HTMLElement>("[data-slot='pane-split']")!;
    expect(split.dataset.axis).toBe("vertical");
    expect(split.hasAttribute("data-pane-stacked")).toBe(true);
    expect(split.dataset.paneMinSize).toBe("300");
    expect(container.querySelector("[role='separator']")).toBeNull();
  });

  it("stops floor propagation across PaneFloorBoundary", () => {
    act(() => {
      root.render(
        <PaneSplit
          id="outer"
          axis="horizontal"
          resize={{ target: "start", defaultSize: 300, minSize: 200, minOtherSize: 200 }}
          start={
            <PaneFloorBoundary>
              <PaneSplit
                id="inner"
                axis="horizontal"
                resize={{ target: "start", defaultSize: 400, minSize: 400, minOtherSize: 400 }}
                start={<div>x</div>}
                end={<div>y</div>}
              />
            </PaneFloorBoundary>
          }
          end={<div>right</div>}
        />,
      );
    });

    const outer = container.querySelector<HTMLElement>("[data-layout-split='outer']")!;
    expect(outer.dataset.paneMinSize).toBe("200");
  });

  it("ignores zero-sized ResizeObserver measurements and collapses single-side splits", () => {
    act(() => {
      root.render(
        <PaneSplit
          id="zero-test"
          axis="horizontal"
          resize={{ target: "start", defaultSize: 240, minSize: 220, minOtherSize: 220 }}
          start={<div>left</div>}
          end={<div>right</div>}
        />,
      );
    });

    const split = container.querySelector<HTMLElement>("[data-layout-split='zero-test']")!;
    act(() => emitResize(split, 800, 600));
    expect(split.hasAttribute("data-pane-stacked")).toBe(false);

    // Zero-sized hidden tab measurement must NOT stack the split.
    act(() => emitResize(split, 0, 0));
    expect(split.hasAttribute("data-pane-stacked")).toBe(false);

    // Single-side collapse removes separator.
    act(() => {
      root.render(<PaneSplit id="single" axis="horizontal" start={<div>only</div>} end={null} />);
    });
    expect(container.querySelector("[data-pane-side='start']")).toBeTruthy();
    expect(container.querySelector("[role='separator']")).toBeNull();
  });

  it("renders refused folded rail as disabled and inert", () => {
    const onCollapsedChange = vi.fn();
    act(() => {
      root.render(
        <PaneSplit
          id="refused"
          axis="horizontal"
          start={<div>a</div>}
          end={<div>b</div>}
          resize={{
            target: "start",
            defaultSize: 240,
            minSize: 200,
            collapse: {
              collapsed: "start",
              onCollapsedChange,
              start: { title: "Inspector", refusal: "Nothing selected" },
            },
          }}
        />,
      );
    });

    const title = container.querySelector<HTMLElement>("[data-slot='pane-rail-title']")!;
    expect(title.hasAttribute("data-disabled")).toBe(true);
    const railBtn = container.querySelector<HTMLButtonElement>("[data-slot='pane-rail']")!;
    act(() => railBtn.click());
    expect(onCollapsedChange).not.toHaveBeenCalled();
  });
});
