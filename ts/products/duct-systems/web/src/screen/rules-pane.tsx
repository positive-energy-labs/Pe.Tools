import { unpriced, type Priced } from "@pe/ducts-web/priced";
import {
  AttentionDocument,
  useMembers,
  useMention,
  type SubjectKey,
} from "@pe/web-kernel/attention";
import { useElementIndex } from "@pe/web-kernel/element-index";
import { observedElements, useNativeObservation } from "@pe/web-kernel/revit/observation";
import { Empty } from "@pe/ui/write";
import { useContext, useEffect, useRef, type MouseEvent, type ReactNode } from "react";
/**
 * THROWAWAY (protoui round 3, E2): the Rules section, "the table is the product" (pressure-drop
 * ledger, 2026-10-04): a person edits a fitting type's table, never a raw coefficient; the rule is
 * family:type plus a geometry condition, and Pe re-looks-up every instance. One root row per rule
 * that governs a fitting in scope (this system, or every system), its condition,
 * instance count and the table choice inline (the one decision, on the rule's own line). A fitting with a stated drop is an exception:
 * an override row under its type's rule, its drop editable. The tree's element rows jump here.
 */
import { ruleByKey } from "@pe/ducts-domain/loss-rules";
import { runsOf } from "@pe/ducts-domain/calc-runs";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { memo, useMemo } from "react";

import { clearWords } from "@pe/ducts-web/inputs";
import type { LossesWork } from "@pe/ducts-web/work";
import { RuleAssignment } from "./rule-assignment.tsx";
import { Chips, DropCell, StagedRules } from "./rules.tsx";
import { hint, revit } from "./words.tsx";
import { elementSubject, workElementId } from "@pe/ducts-domain/work-subject";

type RuleNode =
  | { kind: "rule"; key: string; ids: number[] }
  | { kind: "override"; key: string; id: number };

/** Each fitting id's rule key, over every fan calc's paths. */
const ruleKey = (rule: string): SubjectKey => `rule:${rule}`;
const familyKey = (n: { family: string | null; ids: ReadonlySet<number> }): SubjectKey =>
  `family:${n.family ?? `#${[...n.ids][0]}`}`;

export function ruleOfIds(priced: Priced | null): Map<number, string> {
  const out = new Map<number, string>();
  for (const run of priced ? runsOf(priced.calcs) : [])
    for (const row of run.rows) if (row.rule && !out.has(row.id)) out.set(row.id, row.rule);
  return out;
}

// Memoized: a selection, a hover or a camera move never re-renders the rules (107 ms per selection
export const RulesTree = memo(function RulesTree({
  snapshot,
  priced,
  groups,
  wide,
  work,
  focus,
  onFocus,
  landing,
  nameOf,
}: {
  snapshot: DuctSnapshot;
  priced: Priced;
  /** The groups of the system in the sentence (stable, `systemScope`); `wide` widens to every system. */
  groups: readonly string[];
  wide: boolean;
  work: LossesWork;
  /** The rule key the tree last jumped to; it is the cursor and scrolls into view. */
  focus: string | null;
  landing?: { readonly id: number; readonly key: string } | null;
  onFocus: (key: string | null) => void;
  nameOf: (id: number) => string;
}) {
  const doc = useContext(AttentionDocument) ?? "";
  const groupOf = useMemo(() => {
    const m = new Map<number, string>();
    for (const n of snapshot.nodes) if (n.groupId) m.set(n.id, n.groupId);
    return m;
  }, [snapshot]);
  const ruleOf = useMemo(() => ruleOfIds(priced), [priced]);
  const roots = useMemo(() => {
    const own = new Set(groups);
    const inScope = (id: number) => wide || own.has(groupOf.get(id) ?? "");
    const ids = new Map<string, Set<number>>();
    for (const [id, key] of ruleOf)
      if (inScope(id)) (ids.get(key) ?? ids.set(key, new Set()).get(key)!).add(id);
    // Owner crossings retain their rule even when this scope has no matching fittings.
    if (focus && ruleByKey(focus) && !ids.has(focus)) ids.set(focus, new Set());
    const overrides = [
      ...new Set([
        ...Object.keys(priced.effective.componentDrops).map((key) => workElementId(snapshot, key)),
        // A restored selection lands on its fitting's drop even where no fan calc reaches it yet.
        ...(landing ? [landing.id] : []),
      ]),
    ].filter(inScope);
    const rules = [...ids]
      .sort(([, a], [, b]) => b.size - a.size)
      .flatMap(([key, set]): RuleNode[] => [
        { kind: "rule", key, ids: [...set] },
        ...overrides
          .filter((id) => ruleOf.get(id) === key)
          .map((id): RuleNode => ({ kind: "override", key: `${key}/o${id}`, id })),
      ]);
    // A stated drop with no pricing rule has no type row to sit under.
    return [
      ...rules,
      ...overrides
        .filter((id) => !ruleOf.has(id))
        .map((id): RuleNode => ({ kind: "override", key: `o${id}`, id })),
    ];
  }, [priced, ruleOf, groupOf, groups, wide, landing, focus]);

  // What staging each rule's table would move, known before anything is edit: the grilles
  const fanOuts = useMemo(() => {
    const runs = runsOf(priced.calcs);
    const count = (key: string) => ({
      // Every grille whose path on any fan's calc carries one of the rule's fittings.
      grilles: new Set(
        runs.flatMap((run) =>
          run.terminal != null && run.rows.some((row) => row.rule === key) ? [run.terminal] : [],
        ),
      ).size,
      systems: new Set(
        [...ruleOf].flatMap(([id, rule]) => (rule === key ? (groupOf.get(id) ?? []) : [])),
      ).size,
    });
    return new Map(
      roots.flatMap((n) => (n.kind === "rule" ? [[n.key, count(n.key)] as const] : [])),
    );
  }, [roots, priced, ruleOf, groupOf]);

  // Fittings no rule prices, by family, plus the families a person has assigned a rule to.
  const unruled = useMemo(() => {
    const own = new Set(groups);
    const inScope = (id: number) => wide || own.has(groupOf.get(id) ?? "");
    const byFamily = new Map<string, { family: string | null; ids: Set<number> }>();
    for (const path of runsOf(priced.calcs))
      for (const row of path.rows)
        if (row.finding === "no-rule" && inScope(row.id)) {
          const key = row.family ?? `#${row.id}`;
          const at = byFamily.get(key) ?? { family: row.family ?? null, ids: new Set<number>() };
          at.ids.add(row.id);
          byFamily.set(key, at);
        }
    for (const family of Object.keys(priced.effective.ruleAssignments))
      if (!byFamily.has(family)) byFamily.set(family, { family, ids: new Set() });
    return [...byFamily.values()].sort((a, b) => b.ids.size - a.ids.size);
  }, [priced, groupOf, groups, wide]);
  const elements = useElementIndex();
  const members = useMemo(
    () =>
      new Map<SubjectKey, SubjectKey[]>([
        ...roots.flatMap((n) =>
          n.kind === "rule" ? [[ruleKey(n.key), elements.keysOf(n.ids)] as const] : [],
        ),
        ...unruled.map((n) => [familyKey(n), elements.keysOf(n.ids)] as const),
      ]),
    [roots, unruled, elements],
  );
  useMembers(doc, members);
  const mention = useMention();
  const observation = useNativeObservation();
  const root = useRef<HTMLDivElement>(null);
  const at = landing
    ? (roots.find((node) => node.kind === "override" && node.id === landing.id)?.key ??
      unruled.find((row) => row.ids.has(landing.id))?.family ??
      focus)
    : focus;
  // The tree's jump (or a review's landing) brings its row into view.
  useEffect(() => {
    if (at)
      root.current
        ?.querySelector(`[data-key="${CSS.escape(at)}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [at]);
  /** A plain row: pressing a rule's row (not one of its controls) picks it; controls are their own. */
  const row = (
    key: string,
    subject: SubjectKey | null,
    ids: readonly number[],
    title: ReactNode,
    meta: ReactNode,
    sub: ReactNode,
    pick = true,
  ) => (
    <li
      key={key}
      data-key={key}
      {...mention(subject)}
      {...revit(observedElements(observation, ids))}
      className="flex flex-col border-b border-line px-gutter py-1"
      onClick={(e: MouseEvent) =>
        pick && !(e.target as Element).closest("button, input, select, a, label") && onFocus(key)
      }
    >
      <span className="flex items-baseline gap-2">
        {pick ? (
          <button
            type="button"
            className="min-w-0 flex-1 truncate text-left"
            onClick={() => onFocus(key)}
          >
            {title}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate">{title}</span>
        )}
        {meta && <span className="text-ink-2">{meta}</span>}
      </span>
      {sub}
    </li>
  );
  const name = (id: number) => nameOf(id)?.trim() || "unnamed element";
  return (
    <div ref={root} className="flex min-w-0 flex-col" data-e-rules={wide ? "all" : "this"}>
      {roots.length ? (
        <ul aria-label="loss rules">
          {roots.map((n) => {
            if (n.kind === "override")
              return row(
                n.key,
                elements.keyOf(n.id),
                [n.id],
                <span>
                  <span data-tone="caution">override</span> · {nameOf(n.id)}
                </span>,
                null,
                // The drop cell takes its own line: inline beside the name it clipped at 280 px (Manual D #5).
                <DropCell
                  segment="componentDrops"
                  id={n.id}
                  subject={elementSubject(snapshot.nodes.find((x) => x.id === n.id)!)}
                  land={landing?.id === n.id ? landing.key : undefined}
                  held={snapshot.nodes.find((x) => x.id === n.id)?.loss?.revitPressureDropInWg}
                  work={work}
                  label={`stated drop on ${name(n.id)}`}
                />,
              );
            const rule = ruleByKey(n.key);
            const missing = unpriced(priced, n.key);
            return row(
              n.key,
              ruleKey(n.key),
              n.ids,
              rule ? `${rule.family} : ${rule.type}` : n.key,
              `×${n.ids.length}${missing ? ` · ${missing} unpriced` : ""}`,
              <div>
                <p>{rule?.cond || "any size"}</p>
                <Chips ruleKey={n.key} priced={priced} work={work} />
                <span
                  data-e-fanout={n.key}
                  {...hint(
                    "What staging another table for this rule would re-price, in every system",
                  )}
                >
                  {clearWords(fanOuts.get(n.key) ?? { grilles: 0, systems: 0 })}
                </span>
              </div>,
            );
          })}
        </ul>
      ) : (
        <Empty story="scope" exit="Read or choose another system">
          No priced fittings
        </Empty>
      )}
      {unruled.length ? (
        <div className="border-t border-line pt-1" data-e-unruled="">
          <p className="px-gutter pb-1 text-small text-ink-2">Unassigned families</p>
          <ul aria-label="unassigned families">
            {unruled.map((n) => {
              const { family, ids } = n;
              const first = landing && ids.has(landing.id) ? landing.id : ids.values().next().value;
              const picked = family
                ? work.doc?.ruleAssignments?.[family]?.edit?.value?.rule
                : undefined;
              return row(
                family ?? `#${first}`,
                familyKey(n),
                [...ids],
                family ?? nameOf(first!),
                ids.size ? `×${ids.size}` : null,
                <div
                  data-e-unruled-family={family ?? undefined}
                  data-e-unruled-ids={[...ids].join(" ")}
                >
                  {family ? <RuleAssignment family={family} work={work} /> : null}
                  {first != null && !picked ? (
                    <DropCell
                      segment="componentDrops"
                      id={first}
                      subject={elementSubject(snapshot.nodes.find((x) => x.id === first)!)}
                      land={landing?.id === first ? landing.key : undefined}
                      held={snapshot.nodes.find((x) => x.id === first)?.loss?.revitPressureDropInWg}
                      work={work}
                      label={`stated drop on ${name(first)}`}
                    />
                  ) : null}
                </div>,
                false,
              );
            })}
          </ul>
        </div>
      ) : null}
      <div className="border-t border-line pt-1">
        <StagedRules priced={priced} work={work} />
      </div>
    </div>
  );
});
