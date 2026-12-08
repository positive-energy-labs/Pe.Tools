import type { LayoutNode, PaneDecl, RouteGraphWire } from "@pe/agent-contracts";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { reduceLayout, SPLIT_FLOOR } from "./layout-graph";
import { PaneReveal } from "./pane-reveal";
import { declaredTeaching, type TeachingLayout } from "./teach";
import { TeachingLayoutView, type TeachingPaneRender } from "./teaching-layout";
import { TeachReference } from "./use-teach";
import { reaches, type Ground, type PaneItem, type PaneSide, type PaneSlots } from "./pane-resize";

export type PaneApi = TeachingPaneRender;
export type GraphPaneState = {
  folded?: boolean;
  /** A pane can anchor more than one seam, including seams on different axes. */
  sizes?: Readonly<Record<string, number>>;
};
export type GraphLayoutState = Readonly<Record<string, GraphPaneState>>;
export interface GraphLayoutViewProps {
  layout: LayoutNode;
  panes: Readonly<Record<string, PaneDecl | RouteGraphWire["panes"][string]>>;
  verbs?: RouteGraphWire["verbs"];
  band?: readonly string[];
  active: (when: Extract<LayoutNode, { kind: "gate" }>["when"]) => boolean;
  bodies: Readonly<Record<string, (pane: PaneApi) => ReactNode>>;
  /** Each pane's head and foot slots, by pane id; a folded pane carries them on its rail. An item
   * that `reveals` a pane runs its press, then the layout's one reveal of that pane. */
  slots?: Readonly<Record<string, PaneSlots>>;
  /** Device state. Omit to retain it locally for this mounted graph. */
  state?: { panes: GraphLayoutState; onChange: (next: GraphLayoutState) => void };
  /** A frame's solve of this reduced tree. When given, the frame owns pose and fit; the graph
   * draws the solution and reports input only. */
  frame?: {
    solution: GraphSolution;
    dispatch: (act: GraphFrameAct) => void;
    /** Wraps a leaf's body, so what it draws can report its floor to the frame. */
    leaf?: (leaf: string, body: ReactNode) => ReactNode;
    /** The ground the frame's splits draw on; given, no frame side recedes to support. */
    ground?: Ground;
    /** Keep split marks tucked away until hover, keyboard focus or drag. */
    resizeReveal?: "interaction";
  };
}
/** The part of a frame solution the graph draws, by declared split id. */
export type GraphSolution = Readonly<{
  splits: Readonly<
    Record<
      string,
      { mode: "fit" | "stack" | "rail"; sizes: readonly number[]; minimums: readonly number[] }
    >
  >;
  folded: readonly string[];
}>;
export type GraphFrameAct =
  | { kind: "size"; split: string; size: number }
  | { kind: "fold" | "expand" | "focus"; leaf: string };

/** A binary seam: `node` is its declared split, `index` the declared child the seam sizes. */
type Binding = {
  id: string;
  node: string;
  index: number;
  owner: string;
  start?: string;
  end?: string;
};
const anchor = (node: TeachingLayout, side: PaneSide): string =>
  "axis" in node ? anchor(node[side], side) : node.id;

function project(
  layout: LayoutNode,
  panes: GraphLayoutViewProps["panes"],
  verbs: RouteGraphWire["verbs"] = {},
) {
  const bindings: Binding[] = [];
  const visit = (node: LayoutNode): TeachingLayout => {
    if (node.kind === "gate") return visit(node.child); // Only open gates survive reduction.
    if (node.kind === "pane") {
      const declared = panes[node.id];
      if (!declared) throw new Error(`Missing pane declaration ${node.id}`);
      return {
        id: node.id,
        label: declared.label,
        purpose: declared.purpose,
        controls: verbControls(
          typeof declared.verbs === "function"
            ? declared.verbs.ids
            : "allowed" in declared.verbs
              ? declared.verbs.allowed
              : declared.verbs,
          verbs,
        ),
      };
    }
    const children = node.children.map(visit);
    const sized = node.sized ?? "start";
    // PaneSplit is binary. Ordered n-ary splits lower to seams sizing each outer child.
    const pair = (lo: number, hi: number): TeachingLayout => {
      if (lo === hi) return children[lo]!;
      const start = sized === "start" ? children[lo]! : pair(lo, hi - 1);
      const end = sized === "end" ? children[hi]! : pair(lo + 1, hi);
      const owner = anchor(sized === "start" ? start : end, sized);
      const id = JSON.stringify([node.id, owner]);
      const foldId = (side: PaneSide, drawn: TeachingLayout, child: LayoutNode) =>
        "axis" in drawn
          ? node.rails?.[side] && (lo + 1 === hi || sized === side) && child.kind === "split"
            ? child.id
            : undefined
          : drawn.id;
      const startId = foldId("start", start, node.children[lo]);
      const endId = foldId("end", end, node.children[hi]);
      const index = sized === "start" ? lo : hi;
      bindings.push({ id, node: node.id, index, owner, start: startId, end: endId });
      const axis = node.axis === "h" ? "horizontal" : "vertical";
      return {
        id,
        axis,
        target: sized,
        size: node.size,
        // An unset `minOtherSize` stays unset: PaneSplit mirrors the sized side's floor.
        minSize: node.minSize ?? SPLIT_FLOOR[axis],
        maxSize: node.maxSize,
        minOtherSize: node.minOtherSize,
        start,
        end,
        rails: node.rails ?? {
          ...("axis" in start ? {} : { start: { title: start.label, collapseBelow: 1 } }),
          ...("axis" in end ? {} : { end: { title: end.label, collapseBelow: 1 } }),
        },
      };
    };
    return pair(0, children.length - 1);
  };
  return { layout: visit(layout), bindings };
}

const effectWords = {
  Read: "Reads information for this tool",
  TransactRead: "Checks information in Revit",
  Navigate: "Opens a view or selects in Revit",
  Handoff: "Starts a Revit command",
  SessionWrite: "Changes the current Revit window",
  Navigate: "Opens a view or selects in Revit",
  Handoff: "Hands a command to Revit",
  WorkWrite: "Saves changes to Work",
  ModelWrite: "Changes the Revit model",
} satisfies Record<RouteGraphWire["verbs"][string]["effect"], string>;

const verbControls = (ids: readonly string[], verbs: RouteGraphWire["verbs"]) =>
  ids.length
    ? [
        {
          kind: "views" as const,
          label: "Actions",
          options: ids.map((key) => {
            const verb = verbs[key];
            if (!verb) throw Error(`Missing verb declaration ${key}`);
            return {
              key,
              label: verb.label,
              says: `${effectWords[verb.effect]}${verb.review === "shown" ? " after you review the changes" : ""}.`,
              technical: `${verb.effect}; review ${verb.review}`,
            };
          }),
        },
      ]
    : [];

/** Reference facts preserve gated panes without claiming they are currently available. */
export function graphTeaching({
  layout,
  panes,
  verbs,
  band,
}: {
  layout: LayoutNode;
  panes: GraphLayoutViewProps["panes"];
  verbs: RouteGraphWire["verbs"];
  band: readonly string[];
}) {
  const projected = project(layout, panes, verbs).layout;
  return declaredTeaching(
    band.length
      ? {
          id: "route-teaching",
          axis: "vertical",
          target: "start",
          size: 56,
          start: { id: "situation", label: "Situation", controls: verbControls(band, verbs) },
          end: projected,
        }
      : projected,
  );
}

/** RouteGraph owns topology and words; TeachingLayout owns Pane, split and measured teaching. */
export function GraphLayoutView({
  layout,
  panes,
  verbs = {},
  band = [],
  active,
  bodies,
  slots,
  state,
  frame,
}: GraphLayoutViewProps) {
  const [local, setLocal] = useState<GraphLayoutState>({});
  const values = state?.panes ?? local;
  const current = useRef(values);
  current.current = values;
  const projection = useMemo(() => {
    const reduced = reduceLayout(layout, active);
    return reduced ? project(reduced, panes, verbs) : null;
  }, [layout, panes, verbs, active]);
  const reference = useMemo(
    () => graphTeaching({ layout, panes, verbs, band }),
    [layout, panes, verbs, band],
  );
  const change = (update: (prior: GraphLayoutState) => GraphLayoutState) => {
    const next = update(current.current);
    current.current = next;
    if (state) state.onChange(next);
    else setLocal(next);
  };
  if (!projection) return null;
  const solution = frame?.solution;
  const folded = (leaf?: string) =>
    !!leaf && (solution ? solution.folded.includes(leaf) : values[leaf]?.folded === true);
  // The layout's one reveal verb. A solved frame knows every fold it made; unsolved, only the
  // folds chosen here are known, so reveal clears those.
  const reveal = (pane: string) => {
    if (!folded(pane)) return;
    if (frame) frame.dispatch({ kind: "expand", leaf: pane });
    else change((prior) => ({ ...prior, [pane]: { ...prior[pane], folded: false } }));
  };
  const revealing = ({ reveals, ...item }: PaneItem): PaneItem =>
    reveals
      ? {
          ...item,
          press: () => {
            const result = item.press();
            reveal(reveals);
            return result;
          },
        }
      : item;
  const pressed =
    slots &&
    Object.fromEntries(
      Object.entries(slots).map(([id, { head, foot }]) => [
        id,
        { head: head?.map(revealing), foot: foot?.map(revealing) },
      ]),
    );
  const folds = Object.fromEntries(
    projection.bindings.map(({ id, start, end }) => {
      const collapsed = folded(start) ? ("start" as const) : folded(end) ? ("end" as const) : null;
      const onChange = (side: PaneSide | null) => {
        if (!frame)
          return change((prior) => ({
            ...prior,
            ...(start ? { [start]: { ...prior[start], folded: side === "start" } } : {}),
            ...(end ? { [end]: { ...prior[end], folded: side === "end" } } : {}),
          }));
        const leaf = (side ?? collapsed) === "start" ? start : end;
        if (leaf) frame.dispatch({ kind: side ? "fold" : "expand", leaf });
      };
      return [id, { collapsed, onChange }];
    }),
  );
  const sizes = Object.fromEntries(
    projection.bindings.map(({ id, node, index, owner }) => [
      id,
      {
        size: solution ? solution.splits[node]?.sizes[index] : values[owner]?.sizes?.[id],
        onChange: (size: number) =>
          frame
            ? frame.dispatch({ kind: "size", split: node, size })
            : change((prior) => ({
                ...prior,
                [owner]: { ...prior[owner], sizes: { ...prior[owner]?.sizes, [id]: size } },
              })),
      },
    ]),
  );
  const solved =
    solution &&
    Object.fromEntries(
      projection.bindings.map(({ id, node, index }) => {
        const split = solution.splits[node];
        const side = folds[id]?.collapsed ?? null;
        const mode = side ? "rail" : split?.mode === "stack" ? "stack" : "fit";
        return [
          id,
          { mode, size: split?.sizes[index], floor: split?.minimums[index], folded: side } as const,
        ];
      }),
    );
  // Focus is interaction history: the frame keeps the side reached for last open under pressure.
  const content = frame
    ? Object.fromEntries(
        Object.entries(bodies).map(([leaf, body]) => [
          leaf,
          (api: PaneApi) => (
            <div
              className="contents"
              onFocusCapture={(event) => reaches(event) && frame.dispatch({ kind: "focus", leaf })}
              onPointerDownCapture={(event) =>
                reaches(event) && frame.dispatch({ kind: "focus", leaf })
              }
            >
              {frame.leaf ? frame.leaf(leaf, body(api)) : body(api)}
            </div>
          ),
        ]),
      )
    : bodies;
  return (
    <TeachReference value={reference}>
      <PaneReveal value={reveal}>
        <TeachingLayoutView
          layout={projection.layout}
          content={content}
          state={{
            slots: pressed,
            folds,
            sizes,
            solved,
            ground: frame?.ground,
            resizeReveal: frame?.resizeReveal,
          }}
        />
      </PaneReveal>
    </TeachReference>
  );
}
