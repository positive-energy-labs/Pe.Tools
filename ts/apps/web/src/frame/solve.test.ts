import { expect, test } from "vite-plus/test";
import { pane, split, type LayoutNode } from "@pe/agent-contracts";
import {
  COMPACT_WIDTH,
  deskRoom,
  hardFloor,
  holdsBeside,
  solveFrame,
  type FrameInput,
} from "./solve";

// ponytail: a seeded loop over a small generator, not fast-check (not installed, and not added).
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(items: readonly T[]) => items[int(0, items.length - 1)]!;
  return { next, int, pick, chance: (p: number) => next() < p };
}
type Random = ReturnType<typeof random>;

function tree(r: Random, depth: number, ids: { n: number }): LayoutNode {
  if (depth === 0 || r.chance(0.3)) return pane(`p${ids.n++}`);
  const children = Array.from({ length: r.int(2, 3) }, () => tree(r, depth - 1, ids));
  return {
    kind: "split",
    id: `s${ids.n++}`,
    children,
    axis: r.pick(["h", "v"] as const),
    sized: r.pick(["start", "end"] as const),
    size: r.int(40, 900),
    ...(r.chance(0.5) && { minSize: r.int(20, 400) }),
    ...(r.chance(0.4) && { minOtherSize: r.int(20, 500) }),
    ...(r.chance(0.2) && { maxSize: r.int(200, 900) }),
    ...(r.chance(0.3) && {
      rails: {
        ...(r.chance(0.6) && { start: { title: "start" } }),
        ...(r.chance(0.6) && { end: { title: "end" } }),
      },
    }),
  };
}

const leavesOf = (node: LayoutNode): string[] =>
  node.kind === "pane"
    ? [node.id]
    : node.kind === "gate"
      ? leavesOf(node.child)
      : node.children.flatMap(leavesOf);
const splitsOf = (node: LayoutNode): Extract<LayoutNode, { kind: "split" }>[] =>
  node.kind === "split" ? [node, ...node.children.flatMap(splitsOf)] : [];

function input(seed: number): FrameInput {
  const r = random(seed);
  const root = tree(r, 3, { n: 0 });
  const leaves = leavesOf(root);
  const width = r.int(120, 2600);
  const height = r.int(120, 1500);
  const captionWidth = r.int(0, width);
  return {
    tree: root,
    measured: {
      viewport: { width, height },
      caption: r.chance(0.5)
        ? { x: r.int(0, width - captionWidth), y: 0, width: captionWidth, height: r.int(24, 48) }
        : null,
      minimums: Object.fromEntries(
        leaves
          .filter(() => r.chance(0.4))
          .map((id) => [id, { width: r.int(0, 500), height: r.int(0, 300) }]),
      ),
      rail: r.pick([24, 32, 40]),
      gutter: r.pick([0, 1, 8]),
    },
    pose: {
      sizes: Object.fromEntries(
        splitsOf(root)
          .filter(() => r.chance(0.5))
          .map((s) => [s.id, r.int(0, 1400)]),
      ),
      folded: leaves.filter(() => r.chance(0.25)),
    },
    history: {
      focused: r.chance(0.5) ? r.pick(leaves) : null,
      expanded: r.chance(0.5) ? r.pick(leaves) : null,
    },
  };
}

const RUNS = 600;
const seeds = Array.from({ length: RUNS }, (_, index) => 0x5eed + index * 7919);
const axisOf = (axis: "h" | "v") => (axis === "h" ? "width" : "height");

test("a declared column rail folds the whole pane stack", () => {
  const given: FrameInput = {
    ...input(1),
    tree: split(
      "columns",
      {
        axis: "h",
        sized: "start",
        size: 420,
        minSize: 280,
        minOtherSize: 360,
        rails: { start: { title: "Systems" } },
      },
      split("systems", { axis: "v", sized: "start", size: 240 }, pane("list"), pane("design")),
      pane("picture"),
    ),
    pose: { sizes: {}, folded: ["systems"] },
    history: { focused: null, expanded: null },
  };
  const solved = solveFrame(given);
  expect(solved.folded).toContain("systems");
  expect(solved.splits.columns?.folded).toEqual([true, false]);
});

test("sizes hold every floor and fill the extent less the rails", () => {
  for (const seed of seeds) {
    const given = input(seed);
    const solved = solveFrame(given);
    for (const node of splitsOf(given.tree!)) {
      const at = solved.splits[node.id]!;
      const gutters = given.measured.gutter * (node.children.length - 1);
      node.children.forEach((child, index) => {
        expect(at.sizes[index], `seed ${seed} ${node.id}[${index}]`).toBeGreaterThanOrEqual(
          at.minimums[index]!,
        );
        if (at.folded[index]) expect(at.sizes[index]).toBe(given.measured.rail);
        else if (child.kind === "pane")
          expect(at.sizes[index]).toBeGreaterThanOrEqual(
            given.measured.minimums[child.id]?.[axisOf(node.axis)] ?? 0,
          );
      });
      const sum = at.sizes.reduce((total, size) => total + size, 0) + gutters;
      const floor = at.minimums.reduce((total, size) => total + size, 0) + gutters;
      // A stack takes the whole axis per child; fit and rail fill it, overflowing only past their floors.
      if (at.mode === "stack")
        expect(at.sizes).toEqual(at.minimums.map((m) => Math.max(at.extent, m)));
      else expect(sum, `seed ${seed} ${node.id}`).toBe(Math.max(at.extent, floor));
    }
  }
});

test("each split is in exactly one of fit, stack or rail", () => {
  for (const seed of seeds) {
    const given = input(seed);
    const solved = solveFrame(given);
    for (const node of splitsOf(given.tree!)) {
      const at = solved.splits[node.id]!;
      const gutters = given.measured.gutter * (node.children.length - 1);
      const need = at.minimums.reduce((total, size) => total + size, 0) + gutters;
      const modes = [
        at.mode === "rail" && at.folded.some(Boolean),
        at.mode === "stack" && !at.folded.some(Boolean) && need > at.extent,
        at.mode === "fit" && !at.folded.some(Boolean) && need <= at.extent,
      ];
      expect(modes.filter(Boolean), `seed ${seed} ${node.id}`).toHaveLength(1);
    }
  }
});

test("the solve is deterministic and idempotent", () => {
  for (const seed of seeds) {
    const given = input(seed);
    const solved = solveFrame(given);
    expect(solveFrame(structuredClone(given))).toEqual(solved);
    expect(solveFrame({ ...given, pose: solved.pose }), `seed ${seed}`).toEqual(solved);
  }
});

/** The one exception to monotone widening (solve.ts `leafOrder`): a split of rails kept `id` open
 *  at the narrower width only because a sibling the person would keep could not draw its floor
 *  there; once it can, it takes the split back. Only the root split is fit-aware. */
function keptForFit(given: FrameInput, id: string) {
  const owner = given.tree?.kind === "split" ? given.tree : null;
  return (
    !!owner &&
    owner.children.every((c) => c.kind === "pane") &&
    owner.children.some((c) => c.kind === "pane" && c.id === id) &&
    owner.children.some(
      (c, index) => c.kind === "pane" && c.id !== id && !holdsBeside(owner, index, given.measured),
    )
  );
}

test("widening the viewport never folds a pane that was open", () => {
  for (const seed of seeds) {
    const given = input(seed);
    const r = random(seed ^ 0xabc);
    const wider = {
      ...given,
      measured: {
        ...given.measured,
        viewport: {
          width: given.measured.viewport.width + r.int(0, 900),
          height: given.measured.viewport.height + r.int(0, 300),
        },
      },
    };
    const before = new Set(solveFrame(given).folded);
    for (const id of solveFrame(wider).folded)
      expect(before.has(id) || keptForFit(given, id), `seed ${seed} ${id}`).toBe(true);
  }
});

test("the last-expanded leaf is open whatever the fit", () => {
  let pressed = 0;
  for (const seed of seeds) {
    const given = input(seed);
    const { expanded } = given.history;
    if (!expanded) continue;
    expect(solveFrame(given).folded, `seed ${seed}`).not.toContain(expanded);
    const unpressed = solveFrame({ ...given, history: { ...given.history, expanded: null } });
    if (unpressed.folded.includes(expanded)) pressed++;
  }
  expect(pressed).toBeGreaterThan(0);
});

test("the band clears the window controls, and a plain tab has no clearance", () => {
  for (const seed of seeds) {
    const given = input(seed);
    const { caption } = solveFrame(given);
    const area = given.measured.caption;
    const width = given.measured.viewport.width;
    if (!area) {
      expect(caption).toEqual({ left: 0, right: 0, top: 0, height: 0 });
      continue;
    }
    // The controls are the titlebar strip outside the area; the band is [left, width - right].
    expect(caption.left).toBeGreaterThanOrEqual(area.x);
    expect(width - caption.right).toBeLessThanOrEqual(area.x + area.width);
    expect(caption.top + caption.height).toBeLessThanOrEqual(area.y + area.height);
  }
});

test("compact holds exactly below the one named threshold", () => {
  for (const width of [1, COMPACT_WIDTH - 1, COMPACT_WIDTH, COMPACT_WIDTH + 1, 4000]) {
    const given = input(1);
    const solved = solveFrame({
      ...given,
      measured: { ...given.measured, viewport: { width, height: 800 } },
    });
    expect(solved.compact).toBe(width < COMPACT_WIDTH);
  }
});

const dock = split(
  "dock",
  {
    axis: "h",
    sized: "start",
    size: 400,
    minSize: 140,
    minOtherSize: 420,
    rails: { start: { title: "start" }, end: { title: "end" } },
  },
  pane("start"),
  pane("end"),
);
const docked = (
  width: number,
  history: FrameInput["history"] = { focused: null, expanded: null },
) =>
  solveFrame({
    tree: dock,
    measured: {
      viewport: { width, height: 800 },
      caption: null,
      minimums: {},
      rail: 32,
      gutter: 1,
    },
    pose: { sizes: {}, folded: [] },
    history,
  });

test("the dock fits at its declared size and yields its sized side first", () => {
  expect(docked(1200).splits.dock).toMatchObject({ mode: "fit", sizes: [400, 799] });
  expect(docked(500)).toMatchObject({
    folded: ["start"],
    splits: { dock: { mode: "rail", sizes: [32, 467] } },
  });
  // The side the person reached for last survives instead.
  expect(docked(500, { focused: "start", expanded: null }).folded).toEqual(["end"]);
});

test("a chosen fold beats the last focus when a split of rails picks its survivor", () => {
  const solved = solveFrame({
    tree: dock,
    measured: {
      viewport: { width: 1200, height: 800 },
      caption: null,
      minimums: {},
      rail: 32,
      gutter: 1,
    },
    pose: { sizes: {}, folded: ["end"] },
    history: { focused: "end", expanded: null },
  });
  expect(solved.folded).toEqual(["end"]);
});

// DRIVER-J4-CONTENT-FLOOR: at 620px Pea drew at 192px and crushed the composer it measured at 356.
test("a measured content floor folds its leaf instead of crushing it", () => {
  const at = (width: number) =>
    solveFrame({
      tree: dock,
      measured: {
        viewport: { width, height: 800 },
        caption: null,
        minimums: { start: { width: 356 } },
        rail: 32,
        gutter: 8,
      },
      pose: { sizes: {}, folded: [] },
      history: { focused: null, expanded: null },
    });
  expect(at(620).folded).toEqual(["start"]);
  expect(at(800).folded).toEqual([]);
  expect(at(800).splits.dock!.sizes[0]).toBeGreaterThanOrEqual(356);
});

test("a frame's hard floor holds measured floors and rails, not declared fold preferences", () => {
  const chat = split(
    "chat-threads",
    { axis: "h", sized: "start", size: 300, minSize: 240, minOtherSize: 643 },
    pane("threads"),
    pane("chat"),
  );
  const measured = { viewport: { width: 1, height: 1 }, caption: null, rail: 32, gutter: 8 };
  const floor = (minimums: FrameInput["measured"]["minimums"]) =>
    hardFloor({
      tree: chat,
      measured: { ...measured, minimums },
      pose: { sizes: {}, folded: [] },
      history: { focused: null, expanded: null },
    });
  expect(floor({ chat: { width: 316 } })).toBe(32 + 8 + 316);
  expect(floor({})).toBe(32 + 8);
});

// S7c (J4b): a route shaped as the desk's tool sheet drew one (its subject gates closed). A press
// opened nothing at 464 px (the route was already under its own floor) and, at 896 px, folded the
// list and the detail while the notes stayed folded: an expanded leaf that did not fit stopped
// every leaf after it from opening.
const sheet = split(
  "sidebar",
  {
    axis: "h",
    sized: "start",
    size: 420,
    minSize: 280,
    maxSize: 760,
    minOtherSize: 400,
    rails: { start: { title: "List" } },
  },
  split(
    "stack",
    { axis: "v", sized: "end", size: 300 },
    pane("list"),
    split("lower", { axis: "v", sized: "end", size: 220 }, pane("rules"), pane("detail")),
  ),
  split(
    "drawing",
    {
      axis: "h",
      sized: "end",
      size: 340,
      minSize: 260,
      maxSize: 520,
      minOtherSize: 360,
      rails: { end: { title: "Notes" } },
    },
    pane("picture"),
    pane("notes"),
  ),
);
test("a press opens the leaf it names, and folds nothing else to do it", () => {
  const solve = (width: number, height: number, folded: string[], expanded: string | null) =>
    solveFrame({
      tree: sheet,
      measured: { viewport: { width, height }, caption: null, minimums: {}, rail: 32, gutter: 8 },
      pose: { sizes: {}, folded },
      history: { focused: null, expanded },
    }).folded;
  // 464 px: the route is under its own floor, so everything that can fold has. Unfolding the list
  // shows it and folds nothing (the detail, which costs no width there, may open with it).
  const narrow = solve(464, 760, [], null);
  expect(narrow).toEqual(["detail", "list", "notes"]);
  const pressed = solve(464, 760, [], "list");
  expect(pressed).not.toContain("list");
  for (const id of pressed) expect(narrow).toContain(id);
  // 896 px: the notes folded by the person; unfolding them opens them and the list and the detail
  // stay open.
  expect(solve(896, 809, ["notes"], null)).toEqual(["notes"]);
  expect(solve(896, 809, [], "notes")).toEqual([]);
});

test("a split of rails keeps a side that fits whenever either side fits", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const r = random(seed);
    const floors = [r.int(80, 900), r.int(80, 900)] as const;
    const root = split(
      "root",
      {
        axis: "h",
        sized: r.pick(["start", "end"] as const),
        size: r.int(100, 600),
        minSize: floors[1],
        minOtherSize: floors[0],
        rails: { start: { title: "a" }, end: { title: "b" } },
      },
      pane("a"),
      pane("b"),
    );
    const width = r.int(200, 1200);
    const solved = solveFrame({
      tree: root,
      measured: {
        viewport: { width, height: 800 },
        caption: null,
        minimums: {},
        rail: 24,
        gutter: 8,
      },
      pose: { sizes: {}, folded: [] },
      history: { focused: r.chance(0.5) ? r.pick(["a", "b"]) : null, expanded: null },
    });
    // The declared floor of each side: `minSize` is the sized side's, `minOtherSize` the other's.
    const sized = root.kind === "split" && root.sized === "start" ? 0 : 1;
    const floor = (index: number) => (index === sized ? floors[1] : floors[0]);
    const fits = (index: number) => floor(index) + 24 + 8 <= width;
    const kept = ["a", "b"].findIndex((id) => !solved.folded.includes(id));
    if (fits(0) || fits(1)) expect(fits(kept), `seed ${seed}`).toBe(true);
  }
});

test("fit never reopens a side of a rails split that the person folded", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const r = random(seed);
    const root = split(
      "root",
      {
        axis: "h",
        sized: "end",
        size: r.int(100, 600),
        minSize: r.int(80, 900),
        minOtherSize: r.int(80, 900),
        rails: { start: { title: "a" }, end: { title: "b" } },
      },
      pane("a"),
      pane("b"),
    );
    const folded = r.pick(["a", "b"] as const);
    const solved = solveFrame({
      tree: root,
      measured: {
        viewport: { width: r.int(200, 1200), height: 800 },
        caption: null,
        minimums: {},
        rail: 24,
        gutter: 8,
      },
      pose: { sizes: {}, folded: [folded] },
      history: { focused: r.chance(0.5) ? r.pick(["a", "b"]) : null, expanded: null },
    });
    expect(solved.folded, `seed ${seed}`).toContain(folded);
  }
});

test("the open sidebar pushes only while the tool keeps its comfort and its floor", () => {
  expect(deskRoom(1036)).toBe("push");
  expect(deskRoom(992)).toBe("push");
  expect(deskRoom(991)).toBe("over");
  expect(deskRoom(696)).toBe("over");
  expect(deskRoom(1200, 1000)).toBe("over");
});
