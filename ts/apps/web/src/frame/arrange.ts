import { pane, split, type LayoutNode, type PaneArrangement } from "@pe/agent-contracts";
import { SPLIT_FLOOR } from "@pe/kit/lang/layout-graph";

type Entry = [id: string, pane: PaneArrangement];
const columns = ["start", "main", "end"] as const;

const columnOf = (pane: PaneArrangement) => pane.column ?? "main";
const floorOf = (entries: readonly Entry[]) =>
  Math.max(SPLIT_FLOOR.horizontal, ...entries.map(([, pane]) => pane.minWidth ?? 0));

const leaf = ([id, entry]: Entry): LayoutNode =>
  entry.when ? { kind: "gate", when: entry.when, child: pane(id) } : pane(id);

function stack([first, ...rest]: [Entry, ...Entry[]]): LayoutNode {
  const [next, ...tail] = rest;
  if (!next) return leaf(first);
  const bottom = !tail.length && first[1].height === undefined ? next[1].height : undefined;
  return split(
    `rows:${first[0]}`,
    {
      axis: "v",
      sized: bottom === undefined ? "start" : "end",
      size: bottom ?? first[1].height ?? 200,
    },
    leaf(first),
    stack([next, ...tail]),
  );
}

export function orderedPanes<Pane extends PaneArrangement>(panes: Readonly<Record<string, Pane>>) {
  const entries = Object.entries(panes);
  return columns.flatMap((column) => entries.filter(([, pane]) => columnOf(pane) === column));
}

/** The first pane in a side column sets its initial width. The whole column contributes its floor. */
export function arrange(panes: Readonly<Record<string, PaneArrangement>>): LayoutNode {
  const entries = orderedPanes(panes);
  const base = entries.some(([, pane]) => columnOf(pane) === "main")
    ? "main"
    : columnOf(entries.at(-1)?.[1] ?? {});
  const centre = entries.filter(([, pane]) => columnOf(pane) === base);
  const [first, ...rest] = centre;
  if (!first) throw Error("A route declares no pane");
  let layout = stack([first, ...rest]);
  for (const side of ["end", "start"] as const) {
    if (side === base) continue;
    const [head, ...tail] = entries.filter(([, pane]) => columnOf(pane) === side);
    if (!head) continue;
    const { width, maxWidth, fold } = head[1];
    const minSize = floorOf([head, ...tail]);
    const outer = stack([head, ...tail]);
    const [left, right] = side === "start" ? [outer, layout] : [layout, outer];
    layout = split(
      `column:${side}`,
      {
        axis: "h",
        sized: side,
        size: width ?? Math.min(minSize * 1.5, maxWidth ?? Infinity),
        minSize,
        maxSize: maxWidth,
        minOtherSize: floorOf(centre),
        ...(fold ? { rails: { [side]: { title: fold } } } : {}),
      },
      left,
      right,
    );
  }
  return layout;
}
