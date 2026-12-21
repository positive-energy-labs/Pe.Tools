import { useEffect, useMemo, useState } from "react";
import { ListTree } from "lucide-react";
import { useElementIndex } from "@pe/web-kernel/element-index";
import { observedElements, useNativeObservation } from "@pe/web-kernel/revit/observation";
import { List, useCollection, type Node, type Query } from "@pe/ui/list";
import { Button, Empty } from "@pe/ui/write";
import { formatQuantity, type Encoding, type Quantity } from "../../encoding.tsx";
import type { TreeNode } from "../network/model.ts";
import { MetaBar, MetaHeader } from "./bar.tsx";
import { col, hint, revit } from "./words.tsx";

export interface TreeCtx {
  trees: readonly TreeNode[];
  scale: number | null;
  criticalKey: string | null;
  grilleName: (node: TreeNode) => string;
  selected: number | null;
  ruleOf: ReadonlyMap<number, string>;
  select: (id: number | null) => void;
  jumpToRule: (ruleKey: string) => void;
  reading: Encoding | null;
  designRate: number;
}

const peakOf = (q: Quantity, ids: readonly number[]) => {
  let best: { id: number; value: number } | null = null;
  for (const id of ids) {
    const value = q.of.get(id);
    if (value != null && (!best || value > best.value)) best = { id, value };
  }
  return best;
};

const inkOf = (encoding: Encoding, q: Quantity, value: number) => {
  if (encoding.kind !== "sequential") return "var(--ink-2)";
  const i = q.edges.findIndex((edge) => value < edge);
  return encoding.bins[`b${i === -1 ? q.edges.length : i}`]?.stroke.ink ?? "var(--ink-2)";
};

function QuantityBar({ encoding, ids }: { encoding: Encoding; ids: readonly number[] }) {
  const q = encoding.quantity!;
  const peak = peakOf(q, ids);
  const share = peak && q.max ? Math.min(1, peak.value / q.max) : null;
  return (
    <span
      className="inline-flex items-center gap-1.5"
      data-e-quantity={peak ? peak.value : ""}
      data-e-peak={peak?.id ?? ""}
      {...hint(peak ? `${formatQuantity(q, peak.value)} ${q.unit}` : `no ${encoding.label} here`)}
    >
      <span {...col(5)} aria-hidden>
        {share != null ? (
          <span className="relative block h-1.5 bg-(--line)">
            <span
              className="absolute inset-y-0 left-0"
              style={{ width: `${share * 100}%`, backgroundColor: inkOf(encoding, q, peak!.value) }}
            />
          </span>
        ) : null}
      </span>
      <span {...col(7, "font-mono")}>{peak ? formatQuantity(q, peak.value) : "—"}</span>
      <span
        {...col(7)}
        {...(peak && peak.id === q.maxId && hint(`the system's max ${encoding.label}`))}
      >
        {peak && peak.id === q.maxId ? <span className="text-ink-2">max</span> : null}
      </span>
    </span>
  );
}

const idsOf = (node: TreeNode): number[] => {
  const out = new Set<number>();
  const walk = (n: TreeNode) => {
    if (n.kind === "element" && n.id != null) out.add(n.id);
    n.children.forEach(walk);
  };
  if (node.id != null) out.add(node.id);
  walk(node);
  return [...out];
};

const idOf = (node: TreeNode) => (node.kind === "run" ? (node.terminal ?? node.id) : node.id);
const all = (nodes: readonly TreeNode[]): TreeNode[] =>
  nodes.flatMap((n) => [n, ...all(n.children)]);
const nodeOf = (n: TreeNode): Node<TreeNode> => ({
  key: n.key,
  item: n,
  ...(n.children.length ? { children: n.children.map(nodeOf) } : {}),
});

export function SystemTree({
  ctx,
  address,
}: {
  ctx: TreeCtx;
  address?: { search: Query; onSearch: (search: Query) => void };
}) {
  const observation = useNativeObservation();
  const elements = useElementIndex();
  const crit =
    ctx.trees.flatMap((t) => t.children).find((r) => r.key === ctx.criticalKey) ??
    ctx.trees[0]?.children[0];
  const runName = (n: TreeNode) =>
    `${n.name.split(" → ")[0]} → ${ctx.grilleName(n)}${n.level ? `, ${n.level}` : ""}`;
  const labelOf = (node: TreeNode) =>
    node.kind === "run"
      ? runName(node)
      : node.kind === "element"
        ? ctx.grilleName(node)
        : node.name;
  const nodes = useMemo(() => ctx.trees.map(nodeOf), [ctx.trees]);
  const open = new Set([...ctx.trees.map((t) => t.key), ...(crit ? [crit.key] : [])]);
  const [picked, setPicked] = useState<string | null>(null);
  const chosen = useMemo(() => {
    const at = all(ctx.trees).filter(
      (n) => n.kind !== "system" && ctx.selected != null && idOf(n) === ctx.selected,
    );
    return (at.find((n) => n.key === picked) ?? at.find((n) => n.kind === "element") ?? at[0])?.key;
  }, [ctx.trees, ctx.selected, picked]);
  const of = useCollection<TreeNode>({
    nodes,
    text: (n) => [labelOf(n), n.kind, n.level, idOf(n)].filter((x) => x != null).join(" "),
    query: address?.search,
    onQuery: address && ((search) => address.onSearch(search)),
    closed: all(ctx.trees).flatMap((n) => (n.children.length && !open.has(n.key) ? [n.key] : [])),
    selected: useMemo(() => new Set(chosen ? [chosen] : []), [chosen]),
    subject: (n) => (n.kind === "element" ? (elements.keyOf(n.id!) ?? "") : `${n.kind}:${n.key}`),
    onPick: (key) => {
      setPicked(key);
      const n = all(ctx.trees).find((x) => x.key === key);
      if (n) ctx.select(idOf(n));
    },
  });
  useEffect(() => {
    if (chosen && chosen !== picked) of.reveal(chosen);
  }, [chosen]); // eslint-disable-line react-hooks/exhaustive-deps -- `of` is remade each render
  const row = (n: TreeNode) => {
    const critical = n.kind === "run" && (n.key === ctx.criticalKey || n.critical != null);
    const over = n.rate != null && n.rate > ctx.designRate;
    const stand = n.critical === "longest" && n.key !== ctx.criticalKey;
    const ruleKey = n.kind === "element" && n.id != null ? ctx.ruleOf.get(n.id) : undefined;
    return {
      lead: critical ? (
        <span {...hint(stand ? "longest developed run: stand-in until priced" : "critical run")}>
          {stand ? "◇" : "◆"}
        </span>
      ) : over ? (
        <span
          className="text-ink-2"
          data-e-over={n.id ?? ""}
          {...hint(
            `friction ${n.rate!.toFixed(3)} in-wg per 100 ft is over the design rate ${ctx.designRate} (a diagnostic, not a blocker)`,
          )}
        >
          ▴
        </span>
      ) : undefined,
      title: (
        <span
          className={
            n.kind === "system" || n.kind === "run"
              ? "font-strong"
              : n.kind === "element"
                ? "text-ink-2"
                : undefined
          }
          data-e-kind={n.kind}
          {...revit(observedElements(observation, idsOf(n)))}
        >
          {labelOf(n)}
        </span>
      ),
      meta: ctx.reading?.quantity ? (
        <QuantityBar encoding={ctx.reading} ids={idsOf(n)} />
      ) : (
        <MetaBar
          value={n.total}
          ft={n.ft}
          selfFt={n.kind === "leg" || n.kind === "element" ? n.selfFt : undefined}
          scale={n.scale}
          partial={n.partial}
          provisional={n.provisional}
          self={n.kind === "leg" || n.kind === "element" ? n.self : ""}
          unpriced={n.unpriced}
          split={n.split}
        />
      ),
      trail: ruleKey ? (
        <Button
          kind="quiet"
          iconOnly
          icon={<ListTree size={14} />}
          label="jump to its type's rule"
          data-e-jump={ruleKey}
          onPress={() => ctx.jumpToRule(ruleKey)}
        />
      ) : undefined,
      sub: n.message ? <span data-e-message="">{n.message}</span> : undefined,
    };
  };
  return (
    <div className="min-w-0">
      <div className="flex min-h-row items-center justify-between gap-2 px-gutter text-small text-ink-2">
        <span
          {...hint(
            "run = the path from the unit to one grille · stretch = the part between two places · part = one duct, fitting or accessory",
          )}
        >
          run · stretch · part
        </span>
        {ctx.reading?.quantity ? (
          <span
            data-e-legend={ctx.reading.key}
            {...hint("bar = the largest under each row; full width = the system's max")}
          >
            {ctx.reading.label}, {ctx.reading.quantity.unit} · max{" "}
            <span className="font-mono">
              {ctx.reading.quantity.max == null
                ? "—"
                : formatQuantity(ctx.reading.quantity, ctx.reading.quantity.max)}
            </span>
          </span>
        ) : (
          <MetaHeader />
        )}
      </div>
      <List
        of={of}
        label="system tree"
        search={{ label: "Search the tree" }}
        empty={
          <Empty story="scope" exit="Choose a system with a run">
            no run in this system
          </Empty>
        }
        row={row}
      />
    </div>
  );
}
