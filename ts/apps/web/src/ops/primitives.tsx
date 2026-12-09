import { useMemo, type ReactNode } from "react";
import { List, Scroll, Table, useCollection, type Node } from "@pe/ui/list";
import { useHint } from "@pe/ui/overlay";
import { ArtifactFrame } from "@pe/ui/pane";
import { Empty } from "@pe/ui/write";
import { revitTarget } from "@pe/web-kernel/revit/element-target";
import "#/ui.css";

export type VizIndex = 1 | 2 | 3 | 4 | 5 | 6;

/** A data-series hue (charts and bars only: I3, colour carries a series, never a plain category). */
export const vizVar = (viz: VizIndex) => `var(--viz-${viz})`;

export function KVGrid({
  items,
  columns = 2,
}: {
  items: { label: string; value: ReactNode; tone?: "caution" }[];
  columns?: 1 | 2 | 3;
}) {
  return (
    <dl
      className="grid gap-x-6 gap-y-2"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0,1fr))` }}
    >
      {items.map((item, i) => (
        <div key={i} className="min-w-0">
          <dt className="text-ink-2">{item.label}</dt>
          <dd
            {...useHint(typeof item.value === "string" ? item.value : null)}
            data-tone={item.tone}
            className="truncate font-mono"
          >
            {item.value ?? "∅"}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export type TreeNode = {
  id: string;
  label: string;
  meta?: ReactNode;
  children?: TreeNode[];
  defaultOpen?: boolean;
  /** A leaf that stands for Revit elements answers right-click with Selection Box and Select (N4). */
  revit?: readonly number[];
};

const nodeOf = (n: TreeNode): Node<TreeNode> => ({
  key: n.id,
  item: n,
  children: n.children?.map(nodeOf),
});
const closedOf = (nodes: readonly TreeNode[], depth = 0): string[] =>
  nodes.flatMap((n) => [
    ...(!(n.defaultOpen ?? depth < 1) && n.children?.length ? [n.id] : []),
    ...closedOf(n.children ?? [], depth + 1),
  ]);

/** An op's tree as the one list (N3): keyboard, "/" search, sticky virtual heads. */
export function TreeView({ nodes, label }: { nodes: TreeNode[]; label: string }) {
  const of = useCollection({
    nodes: useMemo(() => nodes.map(nodeOf), [nodes]),
    text: (n: TreeNode) => n.label,
    closed: useMemo(() => closedOf(nodes), [nodes]),
    onPick: () => {},
  });
  return (
    <Scroll className="max-h-128">
      <List
        of={of}
        label={label}
        search={{ label: `Search ${label}` }}
        empty={
          <Empty story="scope" exit="run the operation on a richer document">
            no {label}
          </Empty>
        }
        row={(n) => ({ title: <span {...revitTarget(n.revit)}>{n.label}</span>, meta: n.meta })}
      />
    </Scroll>
  );
}

/** A column is its header, a sortable string value, and optionally a richer face. */
export type OpColumn<T> = {
  field: string;
  label: string;
  value: (row: T) => string;
  cell?: (row: T) => ReactNode;
  numeric?: boolean;
};

/** A read-only result table on the artifact plane: every column sorts by its value, search on top. */
export function OpTable<T>(p: {
  label: string;
  caption?: string;
  rows: readonly T[];
  rowKey: (row: T) => string;
  columns: readonly OpColumn<T>[];
}) {
  const of = useCollection({
    nodes: useMemo(() => p.rows.map((item) => ({ key: p.rowKey(item), item })), [p.rows]),
    text: (row: T) => p.columns.map((c) => c.value(row)).join(" "),
    fields: p.columns.map((c) => ({ id: c.field, label: c.label, of: c.value })),
    onPick: () => {},
  });
  return (
    <ArtifactFrame label={p.caption ?? p.label}>
      <Scroll className="max-h-112">
        <Table
          of={of}
          label={p.label}
          search={{ label: `Search ${p.label}` }}
          columns={p.columns.map((c) => ({
            field: c.field,
            cell: (row: T) => (
              <span className={c.numeric ? "block text-right font-mono" : undefined}>
                {(c.cell ?? c.value)(row)}
              </span>
            ),
          }))}
        />
      </Scroll>
    </ArtifactFrame>
  );
}
