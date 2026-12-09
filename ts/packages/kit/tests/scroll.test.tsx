// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  assertScrollOwner,
  Scroll,
  useRowHeight,
  useScroller,
} from "../src/components/lang/scroll";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Scroll", () => {
  it("provides scroller ref, axis attributes, maxHeight, and forwards ref", () => {
    const ref = createRef<HTMLDivElement>();
    let observed: HTMLElement | null = null;
    function Probe() {
      observed = useScroller();
      return <div data-testid="child">hello</div>;
    }

    act(() => {
      root.render(
        <Scroll ref={ref} axis="both" maxHeight="320px" fieldClassName="p-2">
          <Probe />
        </Scroll>,
      );
    });

    const el = container.querySelector<HTMLDivElement>("[data-scroll]")!;
    expect(el).toBeTruthy();
    expect(el.dataset.axis).toBe("both");
    expect(el.style.maxHeight).toBe("320px");
    expect(ref.current).toBe(el);
    expect(observed).toBe(el);
    expect(el.querySelector("[data-scroll-field]")?.className).toContain("p-2");
  });

  it("useRowHeight reads --item-h from scroller and falls back to 20", () => {
    let height = 0;
    function Probe() {
      height = useRowHeight();
      return null;
    }

    act(() => {
      root.render(
        <Scroll style={{ ["--item-h" as string]: "28px" }}>
          <Probe />
        </Scroll>,
      );
    });
    expect(height).toBe(28);

    act(() => {
      root.render(<Probe />);
    });
    expect(height).toBe(20);
  });

  it("assertScrollOwner passes when clean and throws on intermediate scroller", () => {
    const owner = document.createElement("div");
    const middle = document.createElement("div");
    middle.setAttribute("data-slot", "rogue-scroll");
    const leaf = document.createElement("div");
    owner.appendChild(middle);
    middle.appendChild(leaf);
    document.body.appendChild(owner);

    expect(() => assertScrollOwner(leaf, owner, "TestList")).not.toThrow();

    middle.style.overflowY = "auto";
    expect(() => assertScrollOwner(leaf, owner, "TestList")).toThrow(/TestList.*rogue-scroll/);

    owner.remove();
  });
});
