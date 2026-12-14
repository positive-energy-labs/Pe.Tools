import {
  AttentionDocument,
  useMembers,
  useMention,
  type SubjectKey,
} from "@pe/web-kernel/attention";
import { useElementIndex } from "@pe/web-kernel/element-index";
import type { SystemNote } from "@pe/ducts-domain/duct-systems/system-list-search";
import { LeaderDiagram } from "../leader-diagram";
import { List, Scroll, Table, useCollection, type Column, type RowParts } from "@pe/ui/list";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button, Empty, OutcomeLine } from "@pe/ui/write";
/**
 * The loss bar the tree draws, and its one-line legend.
 * Full width is the group's critical run (Pe's largest fan-to-grille total), so the critical row
 * fills its track and every other row reads as a share of it. Unpriced draws no track: an empty bar
 * would read as zero loss.
 */
import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { tableOf, type Priced } from "./priced.ts";
import type { LossesWork } from "../../work.ts";
import { assignFamilyRule } from "./rule-assignment.tsx";
import { barRows, ruleConditions, selectedBarRow, type BarRow } from "./bar-model.ts";
import { fanLoad } from "@pe/ducts-domain/duct-systems/fan-headroom";
import type { Provisional } from "@pe/ducts-domain/calc-runs";
import { observedElements, useNativeObservation } from "@pe/web-kernel/revit/observation";
import { col, hint as hinted, revit } from "./words.tsx";

import type { Split, SplitPart } from "@pe/ducts-domain/duct-systems/loss-split";
import type { systemList } from "@pe/ducts-domain/duct-systems/system-list";

import { DuctsOwner } from "../pane-context.tsx";

const RuleContext = createContext<{
  nodes: ReadonlyMap<number, DuctSnapshot["nodes"][number]>;
  work: LossesWork;
  priced: Priced | null;
} | null>(null);
export function BarRules({
  snapshot,
  work,
  priced,
  children,
}: {
  snapshot: DuctSnapshot;
  work: LossesWork;
  priced: Priced | null;
  children: ReactNode;
}) {
  const nodes = useMemo(() => new Map(snapshot.nodes.map((node) => [node.id, node])), [snapshot]);
  const value = useMemo(() => ({ nodes, work, priced }), [nodes, work, priced]);
  return <RuleContext value={value}>{children}</RuleContext>;
}

export const fmt = (n: number | null | undefined, d = 3) => (n == null ? "—" : n.toFixed(d));

/** Equivalent feet as an engineer reads them: whole feet, one place under ten. */
export const fmtFt = (ft: number | null | undefined) =>
  ft == null ? "—" : Math.abs(ft) < 10 ? ft.toFixed(1) : Math.round(ft).toLocaleString("en-US");

/** The three parts of a run, in bar order (air order: the unit, the ducts, the grille). The bar is one ink: colour here would claim a meaning the parts do not have. */
const PARTS = [
  {
    key: "unit",
    word: "unit end",
    says: "passive devices in series with the fan (coil, dehu)",
  },
  {
    key: "duct",
    word: "ducts & fittings",
    says: "straight duct and every fitting between the unit and the grille",
  },
  { key: "terminal", word: "grille", says: "the terminal's own drop" },
] as const;

/** A run's loss pieces are keyed by the run's last row (its terminal) and the piece's own key. */
const splitKey = (split: Split, piece: string): SubjectKey =>
  `split:${split.rows.at(-1)?.id}/${piece}`;
function useSplitMembers(split: Split, pieces: readonly { key: string; ids: readonly number[] }[]) {
  const doc = useContext(AttentionDocument) ?? "";
  const elements = useElementIndex();
  const members = useMemo(
    () => new Map(pieces.map((piece) => [splitKey(split, piece.key), elements.keysOf(piece.ids)])),
    [split, pieces, elements],
  );
  useMembers(doc, members);
}

/** The bar's one ink; groups are told apart by hairline dividers and, in the popover, leader lines. */
const INK = "var(--ink-2)";

/**
 * A run's loss as abutting segments against `scale`: one per element group (a duct type, a fitting
 * family type, ...), each set off by a hairline of the ground, all in one ink. A segment's
 * width is its in-wg share; hovering one lights the elements that pay it, leaving gives the row's set back.
 */
function SplitFill({
  split,
  scale,
  hint = true,
}: {
  split: Split;
  scale: number;
  /** Each segment its own hint. The all-systems list draws none: its row's title carries the hint. */
  hint?: boolean;
}) {
  const observation = useNativeObservation();
  const mark = useMention();
  const pieces = useMemo(
    () => [
      ...split.groups.map((group) => ({ key: group.key, ids: group.ids })),
      ...PARTS.map(({ key }) => ({ key: `${key}?`, ids: split[key].ids })),
    ],
    [split],
  );
  useSplitMembers(split, pieces);
  const tip = (content: string) => (hint ? hinted(content) : {});
  let at = 0;
  return (
    <>
      {PARTS.map(({ key, word }) => {
        const part: SplitPart = split[key];
        const segments = split.groups
          .filter((g) => g.part === key && g.dp > 0)
          .map((group) => {
            const target = observedElements(observation, group.ids);
            const left = at;
            at += group.dp / scale;
            return (
              <span
                key={group.key}
                className="absolute inset-y-0"
                data-e-split={key}
                data-e-group={group.label}
                {...revit(target)}
                {...tip(
                  `${group.label} ${fmt(group.dp, LOSS_PLACES)} in-wg (${Math.round((group.dp / scale) * 100)}% of the fan)`,
                )}
                style={{
                  left: `${left * 100}%`,
                  width: `${Math.min(1 - left, group.dp / scale) * 100}%`,
                  backgroundColor: INK,
                  boxShadow: "inset -1px 0 0 var(--page)",
                }}
                {...mark(splitKey(split, group.key))}
              />
            );
          });
        // Unknown is drawn, never blank: a dashed stub past any known share. Ducts skip it: an unpriced
        // fitting already says so on its own row, and its stub would sit on the grille's.
        const target = observedElements(observation, part.ids);
        const stub =
          part.unpriced > 0 && key !== "duct" ? (
            <span
              key={`${key}?`}
              className="absolute inset-y-0 w-1.5 border border-dashed"
              data-e-split={`${key}-unpriced`}
              {...revit(target)}
              {...tip(`${word}: ${part.unpriced} with no drop, so this part is unknown (not zero)`)}
              style={{ left: `min(${at * 100}%, calc(100% - 6px))`, borderColor: INK }}
              {...mark(splitKey(split, `${key}?`))}
            />
          ) : null;
        return [...segments, stub];
      })}
    </>
  );
}

/** One thing wrong or unsure about a system: its tone, its one-word mark and its sentence. */
export interface SystemIssue {
  tone: "alarm" | "caution";
  /** The mark's word: what a glance must read without hovering. */
  word: string;
  says: string;
}

/**
 * Everything a system's row has to say beyond its number, worst first, so a dash is never bare.
 * Empty is a priced system in range, with a stated rating, resting on no unruled join.
 */

export function systemIssues(s: {
  total: number | null;
  rating: number | null;
  fanless: boolean;
  blocked: boolean;
  provisional: Provisional;
  /** A Fix row holds the system's ESP (`systemsNeedingFix`, the inbox's own rule). */
  needsFix?: boolean;
  /** The system's walked networks; none means it is not walked yet. */
  groups?: readonly unknown[];
}): SystemIssue[] {
  const load = fanLoad(s.total, s.rating);
  return [
    s.fanless && { tone: "alarm", word: "no fan", says: "needs a fix: no fan" },
    s.blocked && { tone: "alarm", word: "blocked", says: "needs a fix: implausible loss" },
    s.needsFix &&
      !s.fanless &&
      !s.blocked && {
        tone: "alarm",
        word: "fix",
        says: "needs a fix: a Fix row holds its ESP back",
      },
    // Not walked yet is calm, not a problem (SURFACE-PHILOSOPHY I2): only a walked network with no
    // fan-to-terminal run wears caution.
    s.total == null &&
      (s.groups?.length ?? 1) > 0 &&
      !s.fanless &&
      !s.blocked && {
        tone: "caution",
        word: "no run",
        says: "not priced: no run from a fan to a terminal was found",
      },
    load.state === "rated" &&
      load.over && {
        tone: "alarm",
        word: "over",
        says: `${load.required.toFixed(3)} required against ${load.available.toFixed(2)} rated`,
      },
    load.state === "unrated" &&
      s.total != null && {
        tone: "caution",
        word: "unrated",
        says: "rating unknown: the unit states no rated external static",
      },
    s.provisional && {
      tone: "caution",
      word: `~${s.provisional.count} join${s.provisional.count === 1 ? "" : "s"}`,
      says: `provisional: rests on ${s.provisional.count} unruled inferred join(s), worst ${s.provisional.worst}`,
    },
  ].filter((issue): issue is SystemIssue => !!issue);
}

/**
 * One number for the row's chip and the scrollbar's shade (kaitpw: "moving both fix and set into
 * the notif total"): the issue words plus the Fix and Set rows waiting in the system's scope.
 */
export function systemNoteCount(
  s: Parameters<typeof systemIssues>[0],
  note: SystemNote | undefined,
): { issues: SystemIssue[]; total: number } {
  const issues = systemIssues({ ...s, needsFix: (note?.fix ?? 0) > 0 });
  return { issues, total: issues.length + (note?.fix ?? 0) + (note?.set ?? 0) };
}

/**
 * A system's state mark: the worst issue's word (and "+n" for the rest of its notes), read without hovering.
 * Shape carries severity as well as tone: an alarm is a filled block, a caution an outlined one.
 * Its popover lists the issues and mounts only while open, so hundreds of rows hold no popover
 * content. Each line opens the system, where its inbox rows are. The picture's plate wears the same mark.
 */
export function SystemMark({
  issues,
  total,
  open,
}: {
  issues: readonly SystemIssue[];
  /** `systemNoteCount().total`: the chip's "+n" counts the same notes the scrollbar shades. */
  total: number;
  open: (() => void) | undefined;
}) {
  // Set rows alone are a note without an issue word: the chip says so rather than hiding the shade.
  const worst: SystemIssue | undefined =
    issues.find((i) => i.tone === "alarm") ??
    issues[0] ??
    (total > 0
      ? { tone: "caution", word: "set", says: "Set rows wait in this system" }
      : undefined);
  if (!worst) return null;
  const tone = `var(--${worst.tone})`;
  return (
    <Popover>
      <PopoverTrigger
        aria-label={issues.map((i) => i.says).join("; ")}
        data-tone={worst.tone}
        data-e-marker={worst.tone}
        // A 16 px mark; its fill states the tone, since a button ground would win over the attribute.
        className="inline-flex h-4 shrink-0 items-center border px-1 font-mono text-small whitespace-nowrap"
        style={{
          borderColor: tone,
          backgroundColor: worst.tone === "alarm" ? tone : "transparent",
          color: worst.tone === "alarm" ? "var(--page)" : tone,
        }}
      >
        {worst.word}
        {total > 1 ? ` +${total - 1}` : ""}
      </PopoverTrigger>
      <PopoverContent
        aria-label="system issues"
        side="bottom"
        align="end"
        style={{ inlineSize: "18rem" }}
      >
        <ul data-e-issues="" aria-label="system issues" className="p-1">
          {issues.map((issue) => (
            <li key={issue.says}>
              <Button kind="quiet" label={issue.says} onPress={open} />
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The all-systems row: the system name, then a minibar filling the rest of the first line, then the
 * ESP Pe computes (over the unit's rating when it states one). The bar is on the system's own scale
 * with the same groups and inks as the strip; with a rating it is required over available, ringed
 * in the alarm tone when over. Unpriced draws no track: an empty bar would read as zero. The
 * state mark after the number carries the issues. The bar draws no tooltips of its own; clicking it opens the shared
 * breakdown popover (`BarPopover`), whose content mounts only while open. Passing over rows never
 * opens an expensive table; the row's own hint still names its fans and state.
 */
export function systemRowParts(
  s: ReturnType<typeof systemList>[number],
  open: (() => void) | undefined,
  note: SystemNote | undefined,
  /** The system's fans in words: the row's hover hint carries them. */
  fans: readonly string[] = [],
  /** The popover's head (the same fans as a table), built only while it is open. */
  head?: () => ReactNode,
): RowParts {
  const { issues, total } = systemNoteCount(s, note);
  const load = fanLoad(s.total, s.rating);
  const over = load.state === "rated" && load.over;
  const scale = load.state === "rated" ? load.available : s.total;
  const hint = [
    `${s.name} · ${s.sub}`,
    s.total == null
      ? null
      : `fan static Pe computes ${s.total.toFixed(3)} in-wg${s.rating != null ? ` of the unit's rated ${s.rating.toFixed(2)}` : ""}`,
    ...fans,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    title: <span {...hinted(hint)}>{s.name}</span>,
    sub: s.sub,
    meta: (
      <span className="flex items-center gap-2" data-e-fact="">
        {s.total != null && scale && s.split ? (
          <BarPopover split={s.split} scale={scale} head={head} className="h-3 w-16">
            <span
              className="relative block h-1.5 w-full bg-(--line)"
              data-e-minibar=""
              data-e-load={load.state === "rated" ? load.ratio.toFixed(3) : ""}
              style={over ? { boxShadow: "0 0 0 1px var(--alarm)" } : undefined}
            >
              <SplitFill split={s.split} scale={scale} hint={false} />
            </span>
          </BarPopover>
        ) : (
          <span className="relative block h-1.5 w-16" aria-hidden data-e-minibar="" />
        )}
        <span className="shrink-0 font-mono" data-tone={over ? "alarm" : undefined}>
          {s.total == null && s.groups.length === 0 ? (
            <span className="text-ink-2">not walked</span>
          ) : (
            fmt(s.total)
          )}
          {load.state === "rated" ? ` / ${fmt(load.available, 2)}` : ""}
        </span>
        <SystemMark issues={issues} total={total} open={open} />
      </span>
    ),
  };
}

/** The loss columns' precision: a short duct really loses ~0.0001 in-wg, and 3 places would read it as 0. */
const LOSS_PLACES = 4;

/** The table keeps tiny groups behind one expandable row, with each segment still led to it. */
function BreakdownList({ split, scale, barW }: { split: Split; scale: number; barW: number }) {
  const context = useContext(RuleContext);
  const [expanded, setExpanded] = useState(false);
  const owner = useContext(DuctsOwner);
  const selected = owner?.selected;
  const entries = useMemo(
    () => barRows(split, scale, context?.nodes ?? new Map()),
    [split, scale, context?.nodes],
  );
  const elements = useElementIndex();
  // A picked row is its split place; a picked element selects the row holding it.
  const picked = entries.find((entry) => selected === splitKey(split, entry.key));
  const element = selected ? elements.idOf(selected) : NaN;
  const current =
    picked ??
    selectedBarRow(entries, Number.isFinite(element) ? { key: "", ids: [element] } : null);
  const small = entries.filter(
    (entry) => entry.dp > 0 && entry.share < 3 && entry.key !== current?.key,
  );
  const rolled = !expanded && small.length > 1;
  const other = rolled
    ? {
        ...small[0]!,
        key: "other",
        label: `other (${small.length})`,
        dp: small.reduce((sum, row) => sum + row.dp, 0),
        share: small.reduce((sum, row) => sum + row.share, 0),
        count: new Set(small.flatMap((row) => row.ids)).size,
        unpriced: small.reduce((sum, row) => sum + row.unpriced, 0),
        ids: small.flatMap((row) => row.ids),
        at: small.flatMap((row) => row.at),
        words: "Expand loss groups",
        tables: [],
        conditions: [],
        rules: [],
      }
    : null;
  const visible = rolled ? [...entries.filter((entry) => !small.includes(entry)), other!] : entries;
  // The bar sits above the table at its left, so led rows read right to left along the bar.
  const led = visible.filter((row) => row.at.length);
  const rows = [...led.reverse(), ...visible.filter((row) => !row.at.length)];
  useSplitMembers(split, rows);
  const barCol = Math.min(144, Math.max(96, barW));

  const choose = (row: BarRow) =>
    row.key === "other" ? setExpanded(true) : owner?.select(splitKey(split, row.key));
  const loss = (row: BarRow) =>
    `${row.dp > 0 || !row.unpriced ? fmt(row.dp, LOSS_PLACES) : "\u2014"}${row.dp > 0 && row.unpriced ? "+?" : ""}`;
  // A table head names its field; no field is declared, so no column sorts.
  const columns: Column<BarRow>[] = [
    {
      field: "in-wg",
      width: "5rem",
      // The leader line ends at this cell's middle.
      cell: (row) => (
        <span data-key={row.key} className="font-mono">
          {loss(row)}
        </span>
      ),
      damage: (row) =>
        split.rows.some((l) => row.ids.includes(l.id) && l.error) ? "blocked loss" : null,
    },
    {
      field: "%",
      width: "3.5rem",
      cell: (row) => (row.dp > 0 || !row.unpriced ? row.share.toFixed(1) : "\u2014"),
    },
    { field: "count", width: "3rem", cell: (row) => row.count },
    {
      field: "loss group",
      cell: (row) => (
        <>
          {row.label}
          {row.unpriced ? <span data-tone="caution"> · {row.unpriced} unpriced</span> : null}
        </>
      ),
    },
    {
      field: "ASHRAE / rule",
      cell: (row) => (
        <span {...hinted(row.words)}>
          <span className="font-mono">{row.tables.join(", ")}</span> {row.words}
        </span>
      ),
    },
    {
      field: "conditions / inputs",
      cell: (row) => {
        const off = row.rules.map((rule) => ruleConditions(rule, row)).filter((c) => c.inactive);
        return row.conditions.length ? (
          <>
            {row.conditions.map((c) => (
              <span key={c} className={off.some((o) => o.words === c) ? "text-ink-2" : undefined}>
                {c}{" "}
              </span>
            ))}
            {off.length ? <span className="text-ink-2">· geometry condition bypassed</span> : null}
          </>
        ) : (
          <span className="text-ink-2">not applicable</span>
        );
      },
    },
  ];
  const of = useCollection({
    nodes: rows.map((item) => ({ key: item.key, item })),
    text: (row: BarRow) => row.label,
    selected: useMemo(() => new Set(current ? [current.key] : []), [current]),
    subject: (row) => splitKey(split, row.key),
    onPick: (key) => choose(rows.find((row) => row.key === key)!),
  });
  return (
    <div className="flex flex-wrap items-start gap-3" data-e-breakdown="">
      <div className="min-w-0 flex-1" style={{ flexBasis: "760px" }}>
        <p className="text-small text-ink-2">
          <span className="font-mono">{fmt(scale)}</span> in-wg
        </p>
        <LeaderDiagram
          label="Loss groups and pricing rules"
          width={barCol}
          track={
            <span className="relative block h-3 w-full">
              <SplitFill split={split} scale={scale} hint={false} />
            </span>
          }
          items={rows.map((row) => ({ key: row.key, at: row.at, dashed: row.key === "other" }))}
        >
          {/* A bounded scroller, so the popover holds a short table and scrolls the rest. */}
          <Scroll className="max-h-96">
            <Table of={of} label="Loss groups and pricing rules" columns={columns} />
          </Scroll>
        </LeaderDiagram>
        {expanded && small.length > 1 ? (
          <Button
            kind="quiet"
            label="Collapse small loss groups"
            onPress={() => {
              setExpanded(false);
              owner?.select("");
            }}
          >
            collapse groups under 3%
          </Button>
        ) : null}
      </div>
      {current && context ? (
        <RulePick key={current.key} row={current} work={context.work} priced={context.priced} />
      ) : null}
    </div>
  );
}

function RulePick({ row, work, priced }: { row: BarRow; work: LossesWork; priced: Priced | null }) {
  const [family, setFamily] = useState(row.families[0] ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const edit = work.doc?.ruleAssignments?.[family]?.edit?.value.rule;
  const pick = async (rule: string) => {
    setPending(true);
    setError(null);
    try {
      const refusal = await assignFamilyRule(work, family, rule);
      setError(refusal?.message ?? null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };
  const choices = useCollection({
    nodes: row.candidates.map((item) => ({ key: item.key, item })),
    text: (rule: BarRow["candidates"][number]) =>
      [priced ? tableOf(priced, rule.key) : rule.table, rule.family, rule.type, rule.cond].join(
        " ",
      ),
    selected: new Set(edit ? [edit] : row.rules.map((current) => current.key)),
    refused: () => (pending ? "Assigning rule" : null),
    onPick: (key) => void pick(key),
  });
  return (
    <aside
      aria-label="ASHRAE rule picker"
      data-e-rule-picker=""
      className="min-w-0 flex-1 border-t border-line pt-2"
      style={{ flexBasis: "280px" }}
    >
      <p>{row.label}</p>
      <p className="my-1 font-mono" data-e-rule-price="">
        {fmt(row.dp, LOSS_PLACES)} in-wg{row.unpriced ? ` + ${row.unpriced} unpriced` : ""}
      </p>
      {!row.candidates.length || !family ? (
        <p className="text-ink-2">{row.words}. No applicable family rule to assign.</p>
      ) : (
        <>
          {row.families.length > 1 ? (
            <select
              data-control
              className="w-full"
              aria-label="Fitting family"
              value={family}
              onChange={(event) => setFamily(event.target.value)}
            >
              {row.families.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          ) : null}
          <p className="mb-2 text-ink-2">
            Every fitting in the family {family} uses this rule, across all systems. An assignment
            overrides automatic geometry matching.
          </p>
          {edit ? (
            <div className="mb-2 flex flex-wrap items-center gap-2" data-e-edit-assignment={family}>
              <strong>edit: {edit}</strong>
              <Button label="Unstage family rule" busy={pending} onPress={() => void pick("")}>
                unstage
              </Button>
            </div>
          ) : null}
          <Scroll className="max-h-64">
            <List
              of={choices}
              label="Applicable ASHRAE rules"
              search
              empty={
                <Empty story="scope" exit="Choose another family">
                  No applicable rules
                </Empty>
              }
              row={(rule) => {
                const condition = ruleConditions(rule, row);
                return {
                  title: `${priced ? tableOf(priced, rule.key) : rule.table} · ${rule.family}`,
                  sub: [
                    `${condition.words}${condition.inactive ? " · not matched" : ""}`,
                    condition.actual,
                    rule.basis,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                };
              }}
            />
          </Scroll>
        </>
      )}
      {error ? <OutcomeLine kind="refused" text={error} /> : null}
    </aside>
  );
}

/**
 * The one breakdown popover: the bar is its trigger (hover or click), the per-group list its
 * content, aligned to the trigger's left edge so the large bar sits under (or over) the hovered
 * one wherever the viewport allows. Single-system strip and every all-systems row use this; the
 * content mounts only while open (Portal owns lazy mounting), so 355 rows hold 355 closed roots.
 */
export function BarPopover({
  split,
  scale,
  head,
  className,
  children,
}: {
  split: Split;
  scale: number;
  /** Drawn above the breakdown, built only while the popover is open. */
  head?: () => ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  // Closed, it holds no breakdown: hundreds of rows keep only their bars.
  const [barW, setBarW] = useState<number | null>(null);
  return (
    <Popover onOpenChange={(open) => setBarW(open ? (trigger.current?.offsetWidth ?? 0) : null)}>
      <PopoverTrigger
        ref={trigger}
        aria-label="loss breakdown by element group"
        data-e-bar-trigger=""
        className={`relative flex items-center ${className ?? ""}`}
      >
        {children}
      </PopoverTrigger>
      {/* A press inside the breakdown stays there: it never picks the row the bar sits in. */}
      <PopoverContent
        aria-label="loss breakdown by element group"
        side="bottom"
        align="start"
        style={{ inlineSize: "min(74rem, 90vw)" }}
        onClick={(e) => e.stopPropagation()}
      >
        {barW !== null && (
          <>
            {head?.()}
            <BreakdownList split={split} scale={scale} barW={barW} />
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function MetaHeader() {
  return (
    <span className="inline-flex items-center gap-1.5" data-e-columns="">
      <span {...col(5)} aria-hidden />
      <span
        {...col(7)}
        {...hinted(
          "effective length from the fan to this row's far end, in equivalent feet at each duct's own friction rate; the small number beside it is the loss in in-wg",
        )}
      >
        Σ eq ft
      </span>
      <span {...col(7)} aria-hidden />
      <span
        {...col(7, "border-l border-line pl-1.5")}
        {...hinted(
          "this row's own effective length, in equivalent feet; the small number beside it is its own loss in in-wg",
        )}
      >
        + eq ft
      </span>
      <span {...col(7)} aria-hidden />
      <span {...col(1)} aria-hidden />
    </span>
  );
}

export function MetaBar({
  partial = false,
  value,
  scale,
  ft,
  provisional = null,
  self,
  selfFt,
  unpriced = null,
  split = null,
}: {
  partial?: boolean;
  value: number | null;
  scale: number | null;
  ft: number | null;
  provisional?: Provisional;
  self?: number | null | "";
  selfFt?: number | null;
  unpriced?: { word: string; why: string } | null;
  split?: Split | null;
}) {
  const share = value != null && scale ? Math.min(1, value / scale) : null;
  const own = unpriced
    ? unpriced.word
    : self === ""
      ? ""
      : selfFt == null
        ? "—"
        : `+${fmtFt(selfFt)}`;
  return (
    <span className="inline-flex items-center gap-1.5" data-e-bar={share ?? ""}>
      <span {...col(5)} aria-hidden>
        {share != null ? (
          <span className="relative block h-1.5 bg-(--line)">
            {split && scale ? (
              <SplitFill split={split} scale={scale} />
            ) : (
              <span
                className="absolute inset-y-0 left-0"
                style={{ width: `${share * 100}%`, backgroundColor: INK }}
              />
            )}
          </span>
        ) : null}
      </span>
      <span
        {...col(7)}
        data-e-ft={ft ?? ""}
        {...hinted(`${fmt(value, LOSS_PLACES)} in-wg to here`)}
      >
        {fmtFt(ft)}
      </span>
      <span {...col(7, "text-small text-ink-2")} {...hinted("loss to here, in-wg")}>
        {fmt(value, LOSS_PLACES)}
        {partial && value != null && <span data-tone="caution"> partial</span>}
      </span>
      {self !== undefined ? (
        <>
          <span
            {...col(7, "border-l border-line pl-1.5")}
            data-e-own={unpriced ? "unpriced" : ""}
            {...hinted(
              unpriced?.why ??
                (typeof self === "number" ? `+${fmt(self, LOSS_PLACES)} in-wg own` : undefined),
            )}
          >
            {own}
          </span>
          <span {...col(7, "text-small text-ink-2")} {...hinted("own loss, in-wg")}>
            {unpriced || self === "" || self == null ? "" : `+${fmt(self, LOSS_PLACES)}`}
            {partial && typeof self === "number" && !unpriced && (
              <span data-tone="caution"> partial</span>
            )}
          </span>
        </>
      ) : null}
      <span {...col(1)} data-tone={provisional ? "caution" : undefined}>
        {provisional ? "~" : ""}
      </span>
    </span>
  );
}
