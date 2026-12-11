import { legendWord, type LegendWord } from "./legend";
/**
 * The one duct-issue taxonomy: every view, the tables, the legend and Chat read it from here.
 * C# emits only the kind (`DuctIssueKind`); what it means, what it blocks and how it is coloured
 * live here. Blocking semantics come from the shared ducts domain. Colour is one tone per `blocks` class (house law:
 * meaning rides `data-tone`); `shade` orders the kinds inside a class. Shades have no tokens yet
 * (owed in the design-system ledger), so a view draws `tone` and may use `shade` only as order.
 */
import type { DuctFinding } from "@pe/duct-systems-contract/ducts-pricing-read";
import { ISSUE_BLOCKS, type Blocks, type IssueKind } from "@pe/ducts-domain/issues";
import { INFERRED_KINDS } from "@pe/ducts-domain/proximity";
import { ElementText } from "./subject-text.tsx";
/** A verdict tone; ground paints each through `data-tone` and names its ink `--<tone>`. */
export type Tone = "alarm" | "caution";
export interface IssueKindInfo {
  /** One to four words; explanation stays in `what`. */
  label: LegendWord;
  /** One sentence. */
  what: string;
  blocks: Blocks;
  color: {
    tone: Tone | undefined;
    shade: number;
  };
}
const TONE: Record<Blocks, Tone | undefined> = {
  walkable: "alarm",
  budgetable: "caution",
  none: undefined,
};
const kind = (key: IssueKind, label: string, what: string, shade: number): IssueKindInfo => ({
  label: legendWord(label),
  what,
  blocks: ISSUE_BLOCKS[key],
  color: { tone: TONE[ISSUE_BLOCKS[key]], shade },
});
export const ISSUE_KINDS: Record<IssueKind, IssueKindInfo> = {
  "open-end": kind(
    "open-end",
    "open end",
    "A connector with nothing attached; caps are not open ends.",
    1,
  ),
  loop: kind("loop", "loop", "The network closes on itself, so flow direction is ambiguous.", 2),
  "no-terminal-flow": kind(
    "no-terminal-flow",
    "terminal no flow",
    "A terminal states no design flow.",
    3,
  ),
  "no-component-drop": kind(
    "no-component-drop",
    "no component drop",
    "An accessory in the path states no pressure drop.",
    1,
  ),
  "default-flex-roughness": kind(
    "default-flex-roughness",
    "default flex roughness",
    "Flex carries the rigid galvanized roughness Revit ships.",
    2,
  ),
  stub: kind("stub", "stub", "A duct under 3 in long, a connector stub between fittings.", 1),
  "implausible-size": kind(
    "implausible-size",
    "odd size",
    "A size or aspect ratio no real duct has.",
    2,
  ),
  "air-type-change": kind(
    "air-type-change",
    "air type change",
    "A joint where two connectors state different air classifications.",
    3,
  ),
  "high-velocity": kind(
    "high-velocity",
    "high velocity",
    "Revit reports 2000 fpm or more on the segment.",
    4,
  ),
  "near-miss": kind(
    "near-miss",
    "near miss",
    "An open end with a vacant, opposed connector within the auto-join gap.",
    5,
  ),
  inline: kind(
    "inline",
    "inline part",
    "A damper or fitting inside a duct, aligned with it, connected to nothing; priced in series on it.",
    6,
  ),
};

/**
 * Who clears a finding, with proximity inferences their own warning tier first: a join the model
 * implies is never taken as correct (kaitpw 2026-10-19), so a person rules on each.
 */
const TIERS: { key: string; label: string; holds: (f: DuctFinding) => boolean }[] = [
  {
    key: "inferred",
    label: "person rules · inferred",
    holds: (f) => INFERRED_KINDS.has(f.kind) || f.kind === "loop-by-inference",
  },
  ...(["person", "pea", "route"] as const).map((clearer) => ({
    key: clearer,
    label: `${clearer} clears`,
    holds: (f: DuctFinding) => f.clearer === clearer,
  })),
];
const tierOf = (f: DuctFinding) => TIERS.find((t) => t.holds(f))!.key;
const RANK = { anomalous: 0, stretched: 1, "near-miss": 2 } as const;
const GRADE_TONE = { anomalous: "alarm", stretched: "caution", "near-miss": undefined } as const;
/**
 * The survey's findings, grouped by who clears them; what the route assumed is spelled out. An
 * inferred join shows its grade, worst first. Nothing is confirmed here: a bridged join is final,
 * and a real one is made by healing in Revit.
 */
export function FindingsList({ findings }: { findings: readonly DuctFinding[] }) {
  if (!findings.length) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-small" data-findings="">
      {TIERS.filter((t) => findings.some((f) => tierOf(f) === t.key)).map((tier) => (
        <div key={tier.key} className="contents" data-tier={tier.key}>
          <dt
            className={tier.key === "inferred" ? "caps" : "caps text-ink-2"}
            data-tone={tier.key === "inferred" ? "caution" : undefined}
          >
            {tier.label}
          </dt>
          <dd>
            {findings
              .filter((f) => tierOf(f) === tier.key)
              .sort((a, b) => (a.grade ? RANK[a.grade] : 3) - (b.grade ? RANK[b.grade] : 3))
              .map((f) => {
                return (
                  <div key={f.id} data-finding={f.id}>
                    <span data-tone={f.assumed || tier.key === "inferred" ? "caution" : "alarm"}>
                      {f.kind}
                    </span>{" "}
                    {f.grade ? (
                      <span data-grade={f.grade} data-tone={GRADE_TONE[f.grade]}>
                        {f.grade}
                      </span>
                    ) : null}{" "}
                    <ElementText text={f.note} ids={f.elementIds} />
                    {f.assumed ? <span className="text-ink-2"> · assumed: {f.assumed}</span> : null}
                  </div>
                );
              })}
          </dd>
        </div>
      ))}
    </dl>
  );
}
