/**
 * Which Pea pane shows at a dock width. Below both floors only one fits, and it is Chat, with
 * Threads folded to its lip; the tracks never add up to more than the dock.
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
const measured = (width: number): FrameInput["measured"] => ({
  viewport: { width, height: 700 },
  caption: null,
  minimums: {},
  rail: 24,
  gutter: 8,
});
const column = (width: number, history = fresh.history) =>
  solveFrame({ tree, measured: measured(width), pose: fresh.pose, history });
const tracks = (width: number, history = fresh.history) => {
  const split = Object.values(column(width, history).splits)[0]!;
  return split.sizes.reduce((sum, size) => sum + size, 0) + 8 * (split.sizes.length - 1);
};

// Threads (240) + seam + the composer's floor (356).
const BOTH = 604;

test.each([router.dock.floor, 400, BOTH - 1])("a %i px dock shows Chat and folds Threads", (w) => {
  expect(column(w).folded).toEqual(["threads"]);
  expect(tracks(w)).toBeLessThanOrEqual(w);
});

test.each([BOTH, router.dock.size])("a %i px dock shows Threads beside Chat", (w) => {
  expect(column(w).folded).toEqual([]);
  expect(tracks(w)).toBeLessThanOrEqual(w);
});

test("pressing a reveal of Chat at the dock's floor keeps the tracks inside the dock", () => {
  const history: Interaction = { focused: null, expanded: "chat" };
  expect(column(router.dock.floor, history).folded).toEqual(["threads"]);
  expect(tracks(router.dock.floor, history)).toBeLessThanOrEqual(router.dock.floor);
});

test("a dock saved at the old 380 px opens at the floor, Chat showing", () => {
  const shell = solveFrame({
    tree: SHEETS,
    measured: measured(1366),
    pose: { sizes: { "route-dock": 380 }, folded: [] },
    history: fresh.history,
  });
  const dock = shell.splits["route-dock"]!.sizes[1]!;
  expect(dock).toBe(router.dock.floor);
  expect(column(dock).folded).toEqual(["threads"]);
  expect(tracks(dock)).toBeLessThanOrEqual(dock);
});
