/**
 * pane/ jsdom falsifiers for size and fold state (src/pane/SPEC.md "Falsifiers" 1, 5–9, as amended by
 * COHESION.md "Pane spec cuts"). jsdom has no layout, so the box is mocked through `offsetWidth`; the
 * drag, wrap, lip geometry and sweep paint are the browser drive's (P1–P7).
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FaultReport, Pane, Split, Surface, useBusy } from "../src/pane/index.tsx";
import { clampSize } from "../src/pane/split.tsx";

// Node 25+ ships its own (file-less) global localStorage, which shadows jsdom's.
const page = (globalThis as unknown as { jsdom: { window: Window } }).jsdom.window;
Object.defineProperty(globalThis, "localStorage", { value: page.localStorage, configurable: true });

beforeEach(() => {
  localStorage.clear();
  // The split box is 1000 px, its sized side draws 300 px.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.querySelector(":scope > [role=separator]") ? 1000 : 300;
    },
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Counter() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>count {n}</button>;
}

const sep = () => screen.getByRole("separator");

describe("size", () => {
  it("clampSize holds both floors and max", () => {
    expect(clampSize(0, 1000, 220, 220)).toBe(220);
    expect(clampSize(Infinity, 1000, 220, 220)).toBe(772);
    expect(clampSize(900, 1000, 220, 220, 760)).toBe(760);
    expect(clampSize(500, 1000, 220, 220)).toBe(500);
  });

  it("controlled: arrows move one 8 px step from the drawn size, Home/End go to floor/max", () => {
    const onSize = vi.fn();
    render(
      <Split
        axis="row"
        sized={{ side: "start", px: 300, max: 600 }}
        size={300}
        onSize={onSize}
        start="a"
        end="b"
      />,
    );
    fireEvent.keyDown(sep(), { key: "ArrowRight" });
    fireEvent.keyDown(sep(), { key: "ArrowLeft" });
    fireEvent.keyDown(sep(), { key: "Home" });
    fireEvent.keyDown(sep(), { key: "End" });
    expect(onSize.mock.calls.flat()).toEqual([308, 292, 220, 600]);
    expect(sep().getAttribute("aria-valuenow")).toBe("300"); // controlled: the owner decides
  });

  it("an end-sized split moves the other way", () => {
    const onSize = vi.fn();
    render(<Split axis="row" sized={{ side: "end", px: 300 }} onSize={onSize} start="a" end="b" />);
    fireEvent.keyDown(sep(), { key: "ArrowRight" });
    expect(onSize).toHaveBeenCalledWith(292);
  });

  it("uncontrolled: persists per id, restores on remount, survives a refusing store", () => {
    const split = <Split id="s" axis="row" sized={{ side: "start", px: 300 }} start="a" end="b" />;
    render(split);
    fireEvent.keyDown(sep(), { key: "ArrowRight" });
    expect(sep().getAttribute("aria-valuenow")).toBe("308");
    expect(JSON.parse(localStorage.getItem("pe.split.s")!)).toEqual({ size: 308, folded: null });
    cleanup();
    render(split);
    expect(sep().getAttribute("aria-valuenow")).toBe("308");
    cleanup();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw Error("refused");
      },
    });
    render(split);
    expect(sep().getAttribute("aria-valuenow")).toBe("300");
    fireEvent.keyDown(sep(), { key: "ArrowRight" }); // writing to a refusing store is silent
    expect(sep().getAttribute("aria-valuenow")).toBe("308");
    Object.defineProperty(globalThis, "localStorage", {
      value: page.localStorage,
      configurable: true,
    });
  });
});

describe("fold", () => {
  it("Enter folds the foldable side to its lip; the lip reopens it at the prior size with state kept", () => {
    const onFold = vi.fn();
    render(
      <Split
        id="f"
        axis="row"
        sized={{ side: "end", px: 320 }}
        onFold={onFold}
        start={<Counter />}
        end="pea"
        startSide={{ fold: "tools", collapseBelow: 420 }}
      />,
    );
    fireEvent.click(screen.getByText("count 0"));
    fireEvent.keyDown(sep(), { key: "Enter" });
    expect(onFold).toHaveBeenLastCalledWith("start");
    const lip = screen.getByRole("button", { name: "› tools" });
    const wrapper = lip.parentElement!;
    expect(wrapper.dataset.folded).toBe("tools");
    expect(wrapper.contains(screen.getByText("count 1"))).toBe(true);
    expect(screen.queryByRole("separator")).toBeNull(); // no seam hangs beside a lip
    fireEvent.click(lip);
    expect(onFold).toHaveBeenLastCalledWith(null);
    expect(wrapper.dataset.folded).toBeUndefined();
    expect(screen.getByRole("button", { name: "count 1" })).toBeTruthy(); // same instance, kept
    expect(sep().getAttribute("aria-valuenow")).toBe("320");
  });

  it("controlled fold renders what the owner says", () => {
    render(
      <Split
        axis="row"
        sized={{ side: "end", px: 320 }}
        folded="end"
        start="a"
        end="b"
        endSide={{ fold: "pea" }}
      />,
    );
    expect(screen.getByRole("button", { name: "‹ pea" }).parentElement!.dataset.folded).toBe("pea");
  });
});

describe("work and fault", () => {
  function Busy({ on }: { on: boolean }) {
    useBusy(on, "fetch");
    return null;
  }
  it("useBusy marks the nearest owner: the pane, else the surface", () => {
    const { container, rerender } = render(
      <Surface>
        <Pane title="P">
          <Busy on />
        </Pane>
      </Surface>,
    );
    const [surface, pane] = [container.firstElementChild!, container.querySelector("section")!];
    expect(pane.getAttribute("data-working")).toBe("fetch");
    expect(pane.getAttribute("aria-busy")).toBe("true");
    expect(surface.hasAttribute("data-working")).toBe(false);
    rerender(
      <Surface>
        <Busy on />
        <Pane title="P">
          <Busy on={false} />
        </Pane>
      </Surface>,
    );
    expect(surface.getAttribute("data-working")).toBe("fetch");
    expect(container.querySelector("section")!.hasAttribute("data-working")).toBe(false);
  });

  it("a throwing body shows its reason and a retry; the rail stays; reported once", () => {
    let fail = true;
    const Body = () => {
      if (fail) throw Error("no host");
      return <p>ok</p>;
    };
    const report = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <FaultReport value={report}>
        <Pane id="p" title="Systems">
          <Body />
        </Pane>
      </FaultReport>,
    );
    expect(screen.getByRole("alert").textContent).toContain("no host");
    expect(screen.getByRole("alert").dataset.tone).toBe("caution");
    expect(screen.getByText("Systems")).toBeTruthy();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]![1]).toBe("p");
    fail = false;
    act(() => screen.getByRole("button", { name: "Retry" }).click());
    expect(screen.getByText("ok")).toBeTruthy();
  });
});
