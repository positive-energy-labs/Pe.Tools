/**
 * Which Pea pane shows at a dock width, and how wide the dock opens. Below both floors only one
 * fits, and it is Chat, with Threads folded to its lip; the tracks never add up to more than the
 * dock. The dock's floor counts that lip at the frame's measured tokens, in either density.
 */
import { expect, test } from "vite-plus/test";
import { arrange } from "../frame/arrange";
import { SHEETS } from "../frame/sheets";
import { solveFrame, type FrameInput, type Interaction } from "../frame/solve";
import { module as chat, router } from "./route";

const tree = arrange(chat.spec.panes);
const fresh: Pick<FrameInput, "pose" | "history"> = {
  pose: { sizes: {}, folded: [] },
  history: { focused: null, expanded: null },
};
const DENSITIES = { default: { rail: 24, gutter: 8 }, compact: { rail: 20, gutter: 4 } } as const;
type Density = keyof typeof DENSITIES;
const measured = (width: number, density: Density = "default"): FrameInput["measured"] => ({
  viewport: { width, height: 700 },
  caption: null,
  minimums: {},
  ...DENSITIES[density],
});
const column = (width: number, history = fresh.history, density: Density = "default") =>
  solveFrame({ tree, measured: measured(width, density), pose: fresh.pose, history });
const tracks = (width: number, history = fresh.history, density: Density = "default") => {
  const split = Object.values(column(width, history, density).splits)[0]!;
  const { gutter } = DENSITIES[density];
  return split.sizes.reduce((sum, size) => sum + size, 0) + gutter * (split.sizes.length - 1);
};
/** The shell's solve of the dock at a window width, and the Pea column it opens. */
const shell = (window: number, density: Density = "default", sizes = {}) =>
  solveFrame({
    tree: SHEETS,
    measured: measured(window, density),
    pose: { sizes, folded: [] },
    history: fresh.history,
  }).splits["route-dock"]!;
const dockAt = (window: number, density: Density = "default", sizes = {}) =>
  shell(window, density, sizes).sizes[1]!;
/** The dock's narrowest width: the shell holds it when a saved width is under it. */
const floorOf = (density: Density) => dockAt(1366, density, { "route-dock": 1 });

// Threads (240) + seam + the composer's floor (356).
const BOTH = 604;

test.each(["default", "compact"] as const)(
  "the %s dock's floor is the chat beside the measured Threads lip and seam",
  (density) => {
    const { rail, gutter } = DENSITIES[density];
    expect(floorOf(density)).toBe(router.dock.floor + rail + gutter);
    expect(column(floorOf(density), fresh.history, density).folded).toEqual(["threads"]);
    expect(tracks(floorOf(density), fresh.history, density)).toBeLessThanOrEqual(floorOf(density));
  },
);

test.each([floorOf("default"), 400, BOTH - 1])("a %i px dock shows Chat and folds Threads", (w) => {
  expect(column(w).folded).toEqual(["threads"]);
  expect(tracks(w)).toBeLessThanOrEqual(w);
});

test.each([BOTH, router.dock.size])("a %i px dock shows Threads beside Chat", (w) => {
  expect(column(w).folded).toEqual([]);
  expect(tracks(w)).toBeLessThanOrEqual(w);
});

test("pressing a reveal of Chat at the dock's floor keeps the tracks inside the dock", () => {
  const history: Interaction = { focused: null, expanded: "chat" };
  const floor = floorOf("default");
  expect(column(floor, history).folded).toEqual(["threads"]);
  expect(tracks(floor, history)).toBeLessThanOrEqual(floor);
});

test("a dock saved at the old 380 px opens at the floor, Chat showing", () => {
  const dock = dockAt(1366, "default", { "route-dock": 380 });
  expect(dock).toBe(floorOf("default"));
  expect(column(dock).folded).toEqual(["threads"]);
  expect(tracks(dock)).toBeLessThanOrEqual(dock);
});

test("a 1366 px window opens the dock at its size: Threads beside the composer's floor", () => {
  expect(dockAt(1366)).toBe(656);
  expect(Object.values(column(656).splits)[0]!.sizes).toEqual([292, 356]);
});

test("a 1920 px window grows Chat, and Threads keeps its width", () => {
  const dock = dockAt(1920);
  expect(dock).toBe(922);
  expect(Object.values(column(dock).splits)[0]!.sizes).toEqual([300, 614]);
});

test("a wide window grows the dock no further than Threads beside the chat's reading width", () => {
  expect(dockAt(3840)).toBe(router.dock.upTo);
});

test("a dock width the person saved wins over the opening share", () => {
  expect(dockAt(1920, "default", { "route-dock": 700 })).toBe(700);
});
