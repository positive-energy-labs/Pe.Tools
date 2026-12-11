// @vitest-environment jsdom
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { RegistryContext } from "@effect/atom-react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  AttentionScope,
  cite,
  citation,
  hovered,
  land,
  landed,
  mention,
  rungOf,
  type Members,
  type Sets,
  type SubjectKey,
} from "../src/attention.tsx";

const none = new Set<SubjectKey>();
const sets = (over: Partial<Sets>): Sets => ({
  selected: none,
  landed: none,
  hover: none,
  cited: none,
  lit: none,
  ...over,
});
const only = (key: SubjectKey) => new Set([key]);

describe("rungOf precedence: selected > landed > hover > cited > lit, null at rest", () => {
  const a: SubjectKey = "e:a";
  const all = sets({
    selected: only(a),
    landed: only(a),
    hover: only(a),
    cited: only(a),
    lit: only(a),
  });
  it.each([
    [all, "selected"],
    [{ ...all, selected: none }, "landed"],
    [{ ...all, selected: none, landed: none }, "hover"],
    [{ ...all, selected: none, landed: none, hover: none }, "cited"],
    [sets({ lit: only(a) }), "lit"],
    [sets({}), null],
  ] as const)("%#", (given, rung) => expect(rungOf(given, only(a))).toBe(rung));
  it("a plural mark takes the strongest rung of any member", () => {
    expect(
      rungOf(sets({ hover: only("e:b"), lit: only(a) }), new Set<SubjectKey>([a, "e:b"])),
    ).toBe("hover");
  });
});

describe("AttentionScope writes data-reach from the atoms", () => {
  afterEach(cleanup);
  const doc = "d";
  const run: SubjectKey = "run:1";
  const members: Members = new Map([[run, ["e:a", "e:b"] as SubjectKey[]]]);

  function mount() {
    const registry = AtomRegistry.make();
    const selected = Atom.make<ReadonlySet<SubjectKey>>(new Set());
    const view = render(
      <RegistryContext value={registry}>
        <AttentionScope doc={doc} selected={selected} members={members}>
          <span data-testid="a" {...mention({ doc, key: "e:a" })}>
            <b data-testid="a-child">a</b>
          </span>
          <span data-testid="b" {...mention({ doc, key: "e:b" })} />
          <span data-testid="run" {...mention({ doc, key: run })} />
        </AttentionScope>
      </RegistryContext>,
    );
    const reach = (id: string) => view.getByTestId(id).getAttribute("data-reach");
    return { registry, selected, view, reach };
  }

  it("is absent at rest", () => {
    const { reach } = mount();
    expect([reach("a"), reach("b"), reach("run")]).toEqual([null, null, null]);
  });

  it("hover from a nested child lights the mark and its plural owner; leaving clears it", () => {
    const { registry, view, reach } = mount();
    act(() => void fireEvent.pointerOver(view.getByTestId("a-child")));
    expect(registry.get(hovered)).toEqual({ doc, key: "e:a" });
    expect([reach("a"), reach("b"), reach("run")]).toEqual(["hover", null, "hover"]);
    act(() => void fireEvent.pointerLeave(view.container.firstElementChild!));
    expect([reach("a"), reach("run")]).toEqual([null, null]);
  });

  it("a citation lights its refs, cites its focus, and selection wins over both", () => {
    const { registry, selected, reach } = mount();
    const ref = (key: SubjectKey, number: number) => ({ doc, key, name: key, number });
    act(() => cite(registry, { owner: "o", refs: [ref("e:a", 1), ref("e:b", 2)], focus: null }));
    expect([reach("a"), reach("b"), reach("run")]).toEqual(["lit", "lit", "lit"]);
    act(() => cite(registry, { owner: "o", refs: [ref("e:a", 1)], focus: { doc, key: "e:a" } }));
    expect([reach("a"), reach("b"), reach("run")]).toEqual(["cited", null, "cited"]);
    act(() => registry.set(selected, new Set<SubjectKey>(["e:a"])));
    expect([reach("a"), reach("run")]).toEqual(["selected", "selected"]);
    act(() => {
      registry.set(selected, new Set());
      registry.set(citation, null);
    });
    expect([reach("a"), reach("b"), reach("run")]).toEqual([null, null, null]);
  });

  it("a landing shows over hover and clears after its window", async () => {
    const { registry, reach } = mount();
    act(() => {
      registry.set(hovered, { doc, key: "e:b" });
      land(registry, { doc, key: "e:b" }, 5);
    });
    expect(reach("b")).toBe("landed");
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(registry.get(landed)).toBeNull();
    expect(reach("b")).toBe("hover");
  });

  it("a mark added after mount is enrolled", async () => {
    const { registry, view, reach } = mount();
    act(() => registry.set(hovered, { doc, key: "e:c" }));
    const late = document.createElement("i");
    Object.entries(mention({ doc, key: "e:c" })).forEach(([k, v]) => late.setAttribute(k, v));
    view.getByTestId("b").append(late);
    await act(() => Promise.resolve());
    expect(late.getAttribute("data-reach")).toBe("hover");
    expect(reach("b")).toBeNull();
  });
});
