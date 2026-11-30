import type { LayoutNode } from "@pe/agent-contracts";
import { SPLIT_FLOOR } from "@pe/kit/lang/layout-graph";

/** The frame is compact below this viewport width: the Situation band leaves the bar for the drawer. */
export const COMPACT_WIDTH = 700;

export type Extent = Readonly<{ width: number; height: number }>;
export type Rect = Readonly<{ x: number; y: number; width: number; height: number }>;
/** Everything the frame measured. The measurement adapter (`measure.ts`) is its only producer. */
export type Measured = Readonly<{
  viewport: Extent;
  /** The Window Controls Overlay titlebar area, the strip free for content; null in a plain tab. */
  caption: Rect | null;
  /** Measured content floors per leaf; the tree's declared floors still hold under them. */
  minimums: Readonly<Record<string, Partial<Extent>>>;
  rail: number;
  gutter: number;
}>;
/** Device state the person chose: seam sizes by split id and folded leaves. */
export type Pose = Readonly<{ sizes: Readonly<Record<string, number>>; folded: readonly string[] }>;
export type Interaction = Readonly<{ focused: string | null; expanded: string | null }>;
export type FrameInput = Readonly<{
  /** Already reduced (`reduceLayout`): closed gates are gone. */
  tree: LayoutNode | null;
  measured: Measured;
  pose: Pose;
  history: Interaction;
}>;
type SplitMode = "fit" | "stack" | "rail";
type SplitSolution = Readonly<{
  mode: SplitMode;
  axis: "h" | "v";
  /** The split's extent along its own axis. */
  extent: number;
  /** One size per child along the axis; a folded child is the rail width. */
  sizes: readonly number[];
  /** One floor per child along the axis; a folded child's is the rail. */
  minimums: readonly number[];
  folded: readonly boolean[];
}>;
export type FrameSolution = Readonly<{
  splits: Readonly<Record<string, SplitSolution>>;
  /** Every folded leaf, chosen or made by the fit, sorted. */
  folded: readonly string[];
  /** The pose as solved: what a writer stores. Solving with it changes nothing. */
  pose: Pose;
  /** The band's clearance from the window controls. All zero without a caption. */
  caption: Readonly<{ left: number; right: number; top: number; height: number }>;
  compact: boolean;
}>;

type Split = Extract<LayoutNode, { kind: "split" }>;
type Axis = "width" | "height";
const along = (split: Split): Axis => (split.axis === "h" ? "width" : "height");
const across = (axis: Axis): Axis => (axis === "width" ? "height" : "width");
const extentOf = (axis: Axis, size: number, cross: number): Extent =>
  axis === "width" ? { width: size, height: cross } : { width: cross, height: size };
const at = (list: readonly number[], index: number) => list[index] ?? 0;

/** The declared floor of a split's child along the split's axis: kit's PaneSplit's, and the sized
 * side's declared lips at the measured rail and seam. */
function declaredFloor(split: Split, index: number, measured: Measured) {
  const own = split.minSize ?? SPLIT_FLOOR[split.axis === "h" ? "horizontal" : "vertical"];
  const sized = split.sized === "start" ? 0 : split.children.length - 1;
  return index === sized
    ? own + (split.lips ?? 0) * (measured.rail + measured.gutter)
    : (split.minOtherSize ?? own);
}

/** A declared rail can fold a group. Implicit rails belong only to individual panes. */
function railable(split: Split, index: number) {
  if (!split.rails) return split.children[index]?.kind === "pane";
  return (
    (index === 0 && !!split.rails.start) ||
    (index === split.children.length - 1 && !!split.rails.end)
  );
}

function foldedChild(split: Split, child: LayoutNode, index: number, open: ReadonlySet<string>) {
  return child.kind !== "gate" && railable(split, index) && !open.has(child.id);
}

function splits(node: LayoutNode | null): Split[] {
  if (!node || node.kind === "pane") return [];
  if (node.kind === "gate") return splits(node.child);
  return [node, ...node.children.flatMap(splits)];
}

function openGroups(tree: LayoutNode | null, closed: readonly string[] = []) {
  return splits(tree).flatMap((split) =>
    split.children.flatMap((child, index) =>
      child.kind === "split" && railable(split, index) && !closed.includes(child.id)
        ? [child.id]
        : [],
    ),
  );
}

/** The smallest extent `node` holds along `axis` with only `open` leaves drawn. */
function minimumExtent(
  node: LayoutNode,
  axis: Axis,
  open: ReadonlySet<string>,
  measured: Measured,
  declared = true,
): number {
  if (node.kind === "gate") return minimumExtent(node.child, axis, open, measured, declared);
  if (node.kind === "pane")
    return open.has(node.id) ? (measured.minimums[node.id]?.[axis] ?? 0) : 0;
  const children = node.children.map((child, index) =>
    foldedChild(node, child, index, open)
      ? axis === along(node)
        ? measured.rail
        : 0
      : Math.max(
          axis === along(node) && declared ? declaredFloor(node, index, measured) : 0,
          minimumExtent(child, axis, open, measured, declared),
        ),
  );
  return axis === along(node)
    ? children.reduce((sum, size) => sum + size, 0) + measured.gutter * (children.length - 1)
    : Math.max(0, ...children);
}

function fits(input: FrameInput, open: ReadonlySet<string>, room = input.measured.viewport) {
  const { tree, measured } = input;
  return (
    !tree ||
    (minimumExtent(tree, "width", open, measured) <= room.width &&
      minimumExtent(tree, "height", open, measured) <= room.height)
  );
}

/** Whether a root split's child can draw its floor with every sibling at its rail. ponytail: the
 *  viewport is the root's extent; a nested split of rails would need its parent's solved extent,
 *  so it keeps the preference alone. */
export function holdsBeside(split: Split, index: number, measured: Measured) {
  const axis = along(split);
  const child = split.children[index];
  const id = child && child.kind !== "gate" ? child.id : "";
  return (
    Math.max(declaredFloor(split, index, measured), measured.minimums[id]?.[axis] ?? 0) +
      (measured.rail + measured.gutter) * (split.children.length - 1) <=
    measured.viewport[axis]
  );
}

/** The leaves that never fold, and the order the rest open in. */
function leafOrder(input: FrameInput) {
  const { focused, expanded } = input.history;
  const chosen = new Set(input.pose.folded);
  const mandatory = new Set<string>();
  const candidates: string[] = [];
  const flexible: string[] = [];
  for (const split of splits(input.tree)) {
    const leaves = split.children.flatMap((child, index) =>
      child.kind === "pane" ? [{ id: child.id, index }] : [],
    );
    const sized = split.sized === "start" ? 0 : split.children.length - 1;
    for (const { id, index } of leaves)
      if (!railable(split, index)) mandatory.add(id);
      else (index === sized ? candidates : flexible).push(id);
    // A split of rails alone keeps one side open: the one the person expanded, else the one
    // reached for last, else an unsized side, else any; of those, first a side whose floor fits
    // beside the others' rails, so a narrow window keeps the side it can draw. This departs from
    // monotone widening (a wider window never folds what a narrower one left open): the narrow
    // window keeps the side that fits, and the preferred side takes the split back once it can
    // draw. The boundary that still holds: every other leaf, and every nested split, is monotone.
    if (
      leaves.length === split.children.length &&
      leaves.every(({ index }) => railable(split, index))
    ) {
      // Only the frame's root split is measured against its true extent, the viewport.
      const holds = ({ index }: { index: number }) =>
        split !== input.tree || holdsBeside(split, index, input.measured);
      const preferred = [
        leaves.find(({ id }) => id === focused && !chosen.has(id)),
        leaves.find(({ id, index }) => index !== sized && !chosen.has(id)),
        ...leaves.filter(({ id }) => !chosen.has(id)),
        ...leaves,
      ].filter((leaf) => leaf !== undefined);
      // Fit never reopens a side the person folded: it chooses among the open sides only.
      const fitting = preferred.find((leaf) => !chosen.has(leaf.id) && holds(leaf));
      mandatory.add(
        (leaves.find(({ id }) => id === expanded) ?? fitting ?? preferred[0])?.id ?? "",
      );
    }
  }
  if (input.tree?.kind === "pane") mandatory.add(input.tree.id);
  const order = [...new Set([expanded, focused, ...flexible, ...candidates])].filter(
    (id): id is string =>
      id !== null &&
      !mandatory.has(id) &&
      (flexible.includes(id) || candidates.includes(id)) &&
      (id === expanded || !chosen.has(id)),
  );
  return { mandatory, order };
}

/** Which leaves stay open. Folding depends only on whether a fixed set fits, so a wider viewport
 * opens a longer prefix of the same order and never folds what a narrower one left open. The leaf
 * the person expanded opens whatever the fit (the splits stack past it), and the room it costs
 * past the viewport is room the rest may open in, so a press that cannot fit stacks the splits
 * instead of folding what it could not displace. */
function openLeaves(input: FrameInput) {
  const { mandatory, order } = leafOrder(input);
  const { expanded } = input.history;
  // The responsive fit may fold individual panes. A whole column closes only on its ear.
  const open = new Set([...mandatory, ...openGroups(input.tree, input.pose.folded)]);
  if (expanded && order.includes(expanded)) open.add(expanded);
  const { tree, measured } = input;
  const room =
    tree && expanded && open.has(expanded)
      ? {
          width: Math.max(measured.viewport.width, minimumExtent(tree, "width", open, measured)),
          height: Math.max(measured.viewport.height, minimumExtent(tree, "height", open, measured)),
        }
      : measured.viewport;
  if (!fits(input, open, room)) return open;
  for (const id of order) {
    if (open.has(id)) continue;
    open.add(id);
    if (!fits(input, open, room)) {
      open.delete(id);
      break;
    }
  }
  return open;
}

/** Share `rest` over `indices` above their floors: equal parts, the remainder to the last. */
function share(
  sizes: number[],
  floors: readonly number[],
  indices: readonly number[],
  rest: number,
) {
  const extra = Math.max(0, rest - indices.reduce((sum, index) => sum + at(floors, index), 0));
  indices.forEach((index, position) => {
    const part = Math.floor(extra / indices.length);
    sizes[index] =
      at(floors, index) +
      part +
      (position === indices.length - 1 ? extra - part * indices.length : 0);
  });
}

function layout(
  node: LayoutNode,
  extent: Extent,
  open: ReadonlySet<string>,
  input: FrameInput,
  out: Record<string, SplitSolution>,
) {
  if (node.kind === "gate") return layout(node.child, extent, open, input, out);
  if (node.kind === "pane") return;
  const { measured, pose } = input;
  const axis = along(node);
  const cross = across(axis);
  const total = Math.max(0, Math.floor(extent[axis]));
  const n = node.children.length;
  const folded = node.children.map((child, index) => foldedChild(node, child, index, open));
  const minimums = node.children.map((child, index) =>
    folded[index]
      ? measured.rail
      : Math.max(declaredFloor(node, index, measured), minimumExtent(child, axis, open, measured)),
  );
  const need = minimums.reduce((sum, size) => sum + size, 0) + measured.gutter * (n - 1);
  const mode: SplitMode = folded.some(Boolean) ? "rail" : need > total ? "stack" : "fit";
  const sizes = [...minimums];
  if (mode === "stack") {
    // The kit draws stacked children in equal rows, with one gutter between them.
    const row = Math.max(0, (extent.height - measured.gutter * (n - 1)) / n);
    node.children.forEach((child, index) => {
      sizes[index] = Math.max(total, at(minimums, index));
      layout(child, { width: extent.width, height: row }, open, input, out);
    });
  } else {
    const rails = folded.filter(Boolean).length * measured.rail;
    const available = total - measured.gutter * (n - 1) - rails;
    const visible = node.children.flatMap((_, index) => (folded[index] ? [] : [index]));
    const sized = node.sized === "start" ? 0 : n - 1;
    const rest = visible.filter((index) => index !== sized);
    if (!folded[sized] && rest.length) {
      const ceiling = available - rest.reduce((sum, index) => sum + at(minimums, index), 0);
      const opening = node.grow
        ? Math.min(node.grow.upTo, Math.max(node.size, node.grow.share * total))
        : node.size;
      const wanted = Math.min(node.maxSize ?? Infinity, Math.round(pose.sizes[node.id] ?? opening));
      sizes[sized] = Math.max(at(minimums, sized), Math.min(ceiling, wanted));
      share(sizes, minimums, rest, available - at(sizes, sized));
    } else share(sizes, minimums, visible, available);
    node.children.forEach((child, index) =>
      layout(child, extentOf(axis, at(sizes, index), extent[cross]), open, input, out),
    );
  }
  out[node.id] = Object.freeze({
    mode,
    axis: node.axis,
    extent: total,
    sizes: Object.freeze(sizes),
    minimums: Object.freeze(minimums),
    folded: Object.freeze(folded),
  });
}

/** The width under which this frame cannot draw without crushing content: every foldable leaf
 * folded, and only measured content floors held. Declared floors are fold preferences, so they
 * stay out; an enclosing frame folds this whole frame's leaf rather than go below this. */
export function hardFloor(input: FrameInput): number {
  return input.tree
    ? minimumExtent(
        input.tree,
        "width",
        new Set([...leafOrder(input).mandatory, ...openGroups(input.tree)]),
        input.measured,
        false,
      )
    : 0;
}

/** The desk's widths beside the tool, as data. ponytail: round 3's tuned numbers (`side` the
 *  sidebar, `comfort` the least a pushed tool keeps), the owner's to move. */
export const DESK = { side: 272, comfort: 720 } as const;
/** The open sidebar pushes the tool while the tool keeps its comfort and its own floor, else it
 *  lies over the tool. Derived from the solved tools pane, never stored. */
export const deskRoom = (pane: number, floor = 0): "push" | "over" =>
  pane - DESK.side >= Math.max(DESK.comfort, floor) ? "push" : "over";

/** The frame's whole arrangement as data: no DOM, no storage, no React. */
export function solveFrame(input: FrameInput): FrameSolution {
  const { measured, tree } = input;
  const open = openLeaves(input);
  const out: Record<string, SplitSolution> = {};
  if (tree) layout(tree, measured.viewport, open, input, out);
  const leaves = Object.values(out).length
    ? splits(tree).flatMap((split) =>
        split.children.flatMap((c, i) =>
          c.kind !== "gate" && foldedChild(split, c, i, open) ? [c.id] : [],
        ),
      )
    : [];
  const { viewport, caption } = measured;
  const left = caption ? Math.min(viewport.width, Math.max(0, caption.x)) : 0;
  return Object.freeze({
    splits: Object.freeze(out),
    folded: Object.freeze([...new Set(leaves.filter((id) => !open.has(id)))].sort()),
    pose: Object.freeze({
      sizes: input.pose.sizes,
      folded: Object.freeze([...new Set(input.pose.folded)].sort()),
    }),
    caption: Object.freeze(
      caption
        ? {
            left,
            right: Math.max(0, viewport.width - Math.max(left, caption.x + caption.width)),
            top: Math.max(0, caption.y),
            height: Math.max(0, caption.height),
          }
        : { left: 0, right: 0, top: 0, height: 0 },
    ),
    compact: viewport.width < COMPACT_WIDTH,
  });
}
