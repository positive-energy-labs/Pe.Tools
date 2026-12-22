interface SplitOptions {
  minSize?: number;
  maxSize?: number;
  minOtherSize?: number;
  /** Folded lips the sized side's floor holds beside `minSize`, each a rail and its seam at the
   * frame's measured tokens: a nested frame that folds that many panes to show its one. */
  lips?: number;
  /** The sized side opens at this share of the split's extent, never under `size` nor over `upTo`.
   * A size the person set still wins. The frame solve reads it; the kit's own resize opens at `size`. */
  grow?: { share: number; upTo: number };
  /** Responsive fallback, deepest split first. Omit for named leaf rails. */
  rails?: Partial<Record<"start" | "end", { title: string; collapseBelow?: number }>>;
  axis: "h" | "v";
  sized: "start" | "end";
  size: number;
}

export type LayoutNode =
  | ({ kind: "split"; id: string; children: readonly LayoutNode[] } & SplitOptions)
  | { kind: "pane"; id: string };

export const split = (
  id: string,
  options: SplitOptions,
  ...children: [LayoutNode, LayoutNode, ...LayoutNode[]]
): LayoutNode => ({ kind: "split", id, ...options, children });
export const pane = (id: string): LayoutNode => ({ kind: "pane", id });

export type GraphJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly GraphJsonValue[]
  | { readonly [key: string]: GraphJsonValue };
