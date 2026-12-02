// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vite-plus/test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useFrameSolve } from "./pose";

// PURGE-21: the witnesses `layout-state.test.ts` held, rebuilt for the frame pose. A fresh Storage
// object stands for a reload, because the pose cache starts over when the Storage changes.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const KEY = "pe.frame.pose";
function storage(seed: Record<string, string> = {}) {
  const items = new Map(Object.entries(seed));
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    items,
  };
}
const pose = (key = "place:a") => renderHook(() => useFrameSolve(null, key)).result;

test("a pose round-trips through storage across a reload", () => {
  const first = storage();
  vi.stubGlobal("localStorage", first);
  const before = pose();
  act(() => before.current.dispatch({ kind: "size", split: "s", size: 321.6 }));
  act(() => before.current.dispatch({ kind: "fold", leaf: "tools" }));
  expect(before.current.solution.pose).toEqual({ sizes: { s: 322 }, folded: ["tools"] });
  vi.stubGlobal("localStorage", storage({ [KEY]: first.items.get(KEY)! }));
  expect(pose().current.solution.pose).toEqual({ sizes: { s: 322 }, folded: ["tools"] });
  expect(pose("place:b").current.solution.pose).toEqual({ sizes: {}, folded: [] });
});

test("malformed stored data yields an empty pose and keeps what still parses", () => {
  vi.stubGlobal(
    "localStorage",
    storage({
      [KEY]: JSON.stringify({
        "place:a": { sizes: { s: -3 }, folded: "tools" },
        "place:b": { sizes: { s: 200 }, folded: ["x"] },
        "place:c": 5,
      }),
    }),
  );
  expect(pose("place:a").current.solution.pose).toEqual({ sizes: {}, folded: [] });
  expect(pose("place:b").current.solution.pose).toEqual({ sizes: { s: 200 }, folded: ["x"] });
  expect(pose("place:c").current.solution.pose).toEqual({ sizes: {}, folded: [] });
  vi.stubGlobal("localStorage", storage({ [KEY]: "not json" }));
  expect(pose().current.solution.pose).toEqual({ sizes: {}, folded: [] });
});

test("unavailable storage never blocks a pose: it reads empty, holds changes in memory and never writes blind", () => {
  const setItem = vi.fn();
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw Error("denied");
    },
    setItem,
  });
  const held = pose();
  expect(held.current.solution.pose).toEqual({ sizes: {}, folded: [] });
  act(() => held.current.dispatch({ kind: "fold", leaf: "tools" }));
  expect(held.current.solution.pose.folded).toEqual(["tools"]);
  // Saved poses it could not read are never overwritten (a3c08c48: saved state is untouched until read).
  expect(setItem).not.toHaveBeenCalled();
});
