interface SplitOptions {
  minSize?: number;
  maxSize?: number;
  minOtherSize?: number;
  lips?: number;
  grow?: { share: number; upTo: number };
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
