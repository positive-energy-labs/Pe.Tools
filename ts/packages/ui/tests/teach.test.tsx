/** teach: mark, SubjectText numbering, useRegions order (src/teach/SPEC.md F3, F5, F6 as amended). */
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  Key,
  SubjectText,
  Tutorial,
  footnotes,
  mark,
  reachScope,
  useRegions,
} from "../src/teach/index.tsx";
import type { Ref, Word } from "../src/teach/index.tsx";
import { Button } from "../src/write/index.tsx";

afterEach(cleanup);

describe("mark", () => {
  it("carries identity and rung, and no rung at rest", () => {
    expect(mark("e:1", "lit")).toEqual({ "data-subject": "e:1", "data-reach": "lit" });
    expect(mark("e:1", null)).toEqual({ "data-subject": "e:1", "data-reach": undefined });
  });

  it("one delegated scope: children of one mark fire once, focus reaches like pointer", () => {
    const seen: (string | null)[] = [];
    render(
      <div ref={reachScope((k) => seen.push(k))}>
        <p {...mark("a", null)}>
          <b data-testid="a1">x</b>
          <i data-testid="a2">y</i>
        </p>
        <button type="button" {...mark("b", null)} />
      </div>,
    );
    const over = (el: Element, related: Element | null = null) => {
      el.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: related }));
    };
    over(screen.getByTestId("a1"));
    over(screen.getByTestId("a2"), screen.getByTestId("a1"));
    screen
      .getByTestId("a2")
      .dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    act(() => screen.getByRole("button").focus());
    expect(seen).toEqual(["a", null, "b"]);
  });
});

describe("SubjectText", () => {
  const word = (r: Ref): Word => ({
    mark: mark(`e:${r.id}`, null),
    name: r.id === "6105264" ? null : `Duct ${r.id}${r.connector ? ` end ${r.connector}` : ""}`,
    kind: "fitting",
  });

  it("two parts naming one subject number once; the fallback is the kind word, never the id", () => {
    const parts = [
      "Ends at ",
      { id: "7" },
      " and ",
      { id: "7", connector: "2" },
      " near ",
      { id: "6105264" },
    ];
    const { container } = render(<SubjectText parts={parts} word={word} />);
    const words = [...container.querySelectorAll("button")].map((b) => b.textContent);
    expect(words).toEqual(["Duct 7¹", "Duct 7 end 2¹", "fitting²"]);
    expect(container.textContent).not.toContain("6105264");
    expect(container.querySelector("[title]")).toBeNull();
  });

  it("a shared footnote owner numbers a heading and its description together", () => {
    const heading = [{ id: "9" }];
    const body = ["See ", { id: "3" }, " then ", { id: "9" }];
    const notes = footnotes(heading, body);
    expect([...notes]).toEqual([
      ["9", 1],
      ["3", 2],
    ]);
    const { container } = render(<SubjectText parts={body} word={word} notes={notes} />);
    expect(container.textContent).toBe("See Duct 3² then Duct 9¹");
  });

  it("pressing a word goes to the subject", () => {
    const onGo = vi.fn();
    render(<SubjectText parts={[{ id: "1" }]} word={(r) => ({ ...word(r), onGo })} />);
    screen.getByRole("button").click();
    expect(onGo).toHaveBeenCalledOnce();
  });
});

describe("Key", () => {
  it("one formatter: a chord reads the same in two places; a gesture names its held keys", () => {
    const { container } = render(
      <>
        <Key chord="Alt+/" />
        <Key chord="Alt+/" />
        <Key pointer="drag" keys={["Shift"]} />
      </>,
    );
    const [a, b, g] = [...container.querySelectorAll("kbd")];
    expect(a!.outerHTML).toBe(b!.outerHTML);
    expect(a!.getAttribute("aria-label")).toBe(a!.textContent);
    expect(g!.textContent).toBe("Shift+Drag");
  });
});

describe("useRegions", () => {
  it("lists named regions in document order with their named controls and gestures; folded stay", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => frames.push(f));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(f: ResizeObserverCallback) {
          observers.push(f);
        }
        observe() {}
        disconnect() {}
      },
    );
    const visible = (el: Element) => !el.closest("[hidden]");
    Element.prototype.checkVisibility = function () {
      return visible(this);
    };
    const { container } = render(
      <main>
        <section data-teach="b" aria-label="Second">
          <Button name="--pe.t.run" label="Run" act={() => null} />
        </section>
        <div data-folded="left">
          <section data-teach="a" aria-label="Folded first" hidden />
        </div>
        <section data-teach="gone" aria-label="Hidden" hidden />
        <section data-teach="anon" />
        <span id="lbl">Labelled</span>
        <section data-teach="c" aria-labelledby="lbl" aria-description="Does c" />
      </main>,
    );
    const root = container.firstElementChild!;
    const gestures = { c: [{ pointer: "wheel", label: "zoom" }] } as const;
    const { result } = renderHook(() => useRegions(root, true, gestures));
    expect(result.current.regions).toEqual([]);
    act(() => observers[0]!([], {} as ResizeObserver));
    act(() => observers[0]!([], {} as ResizeObserver));
    expect(frames).toHaveLength(1); // batched to one frame
    act(() => frames[0]!(0));
    const r = result.current;
    expect(r.regions.map((x) => [x.id, x.label, x.state])).toEqual([
      ["b", "Second", "shown"],
      ["a", "Folded first", "folded"],
      ["c", "Labelled", "shown"],
    ]);
    expect(r.unnamed).toBe(1);
    expect(r.regions[0]!.controls.map((c) => c.name)).toEqual(["--pe.t.run"]);
    expect(r.regions[2]).toMatchObject({ purpose: "Does c", gestures: gestures.c });
    vi.unstubAllGlobals();
  });
});

describe("Tutorial miniature", () => {
  it("separates the numbers of regions whose corners coincide", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => frames.push(f));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal("CSS", { escape: (s: string) => s }); // jsdom has no CSS namespace
    const watching = new Map<Element, ResizeObserverCallback>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private f: ResizeObserverCallback) {}
        observe(el: Element) {
          watching.set(el, this.f);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    Element.prototype.checkVisibility = () => true;
    const rect = (x: number, y: number, width: number, height: number) => () =>
      ({ x, y, width, height }) as DOMRect;
    const { container } = render(
      <main>
        <section data-teach="a" aria-label="Outer" />
        <section data-teach="b" aria-label="Inner" />
        <section data-teach="c" aria-label="Apart" />
      </main>,
    );
    const root = container.firstElementChild!;
    root.getBoundingClientRect = rect(0, 0, 480, 270);
    const [a, b, c] = root.querySelectorAll("section");
    a!.getBoundingClientRect = rect(10, 10, 200, 100);
    b!.getBoundingClientRect = rect(10, 10, 80, 40); // same corner as a
    c!.getBoundingClientRect = rect(300, 200, 50, 50);
    render(<Tutorial id="t" root={root} />);
    const sheet = document.getElementById("t")!;
    act(() => {
      sheet.dispatchEvent(Object.assign(new Event("toggle"), { newState: "open" }));
    });
    act(() => watching.get(root)!([], {} as ResizeObserver));
    act(() => frames.at(-1)!(0));
    const at = [...sheet.querySelectorAll("svg text")].map((t) => [
      Number(t.getAttribute("x")),
      Number(t.getAttribute("y")),
    ]);
    // em = 480 / 24 = 20: the second number steps one number's width (0.9 em) past the first.
    expect(at).toEqual([
      [10, 10],
      [28, 10],
      [300, 200],
    ]);
    vi.unstubAllGlobals();
  });
});
