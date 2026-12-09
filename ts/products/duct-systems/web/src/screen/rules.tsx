import { appliedTableOf, tableOf, type Priced } from "@pe/ducts-web/priced";
/** proto: copied from losses-view.tsx (round 3, E2 Rules section). */
import { cellPatches, type RouteStatePatch } from "@pe/host-contracts/agent";
import { type DuctsDesign } from "@pe/duct-systems-contract/ducts";
import { fanWriteSegments } from "@pe/fans-contract/product";
import { LOSS_RULES, ruleByKey } from "@pe/ducts-domain/loss-rules";
import { Button } from "@pe/kit/lang/button";
import { cellFromDraft, StateCell } from "@pe/kit/lang/cell";
import { ValueDiff } from "@pe/kit/lang/outcome";
import type { LossesWork } from "@pe/ducts-web/work";
import { PressureEquivalent } from "./pressure-equivalent.tsx";

/** Stage a rule's table; staging the table already edit takes it back. */
const tablePatches = (doc: DuctsDesign | null, key: string, table: string): RouteStatePatch[] => {
  const cell = doc?.rules[key] ?? {};
  return cell.edit?.value.table === table
    ? cellPatches(["rules"], key, cell, { kind: "clear" })
    : cellPatches(["rules"], key, cell, { kind: "set", rung: { value: { table } } });
};
export function DropCell({
  segment,
  id,
  subject,
  held,
  work,
  label,
  land,
}: {
  land?: string;
  segment: "terminalDrops" | "componentDrops";
  id: number;
  subject: string;
  held: number | null | undefined;
  work: LossesWork;
  label: string;
}) {
  const key = subject;
  const cell = work.doc?.[segment][key] ?? {};
  const authored = cell.edit?.value;
  return (
    <span
      className="inline-flex items-baseline gap-1 whitespace-nowrap"
      aria-label={label}
      data-e-cell={`${segment}:${id}`}
    >
      <StateCell
        {...cellFromDraft(cell, {
          value: authored ? String(authored.inWg) : held == null ? "" : String(held),
          cap: "locked",
          capReason: "Fan inputs are unavailable",
          note: authored && held != null ? `Revit holds ${held}` : undefined,
        })}
        scale="row"
        land={land}
        unit={{ label: "in-wg", short: "wg" }}
        numeric={{ min: 0, digits: 4 }}
        placeholder="—"
        transitions={[]}
      />
      <PressureEquivalent inWg={authored?.inWg ?? held} />
    </span>
  );
}
export function Chips({
  ruleKey,
  priced,
  work,
}: {
  ruleKey: string;
  priced: Priced;
  work: LossesWork;
}) {
  const rule = ruleByKey(ruleKey)!;
  const edit = priced.effective.rules[ruleKey]?.table.toUpperCase();
  if (rule.options.length === 1) return <span className="face-mono">{rule.options[0]}</span>;
  // The pressed chip is the table every instance is looked up under now; a edit one also wears
  return (
    <span
      role="group"
      aria-label={`${rule.family} : ${rule.type} table`}
      className="flex flex-wrap gap-1"
    >
      {rule.options.map((table) => {
        const isStaged = edit === table.toUpperCase();
        return (
          <Button
            key={table}
            // A row's second line sets its buttons quiet; a table chip is a framed pick.
            kind="framed"
            label={table}
            reason={
              isStaged
                ? `${table} is edit for every ${rule.family} : ${rule.type}; pick it again to take it back`
                : `Stage ${table} for every ${rule.family} : ${rule.type}${rule.cond ? ` (${rule.cond})` : ""}`
            }
            pressed={table.toUpperCase() === tableOf(priced, ruleKey).toUpperCase()}
            onClick={() => void work.write(tablePatches(work.doc, ruleKey, table))}
          >
            {isStaged ? (
              <span data-tone="caution" data-edit-table={table}>
                {table}
              </span>
            ) : (
              table
            )}
          </Button>
        );
      })}
    </span>
  );
}
/** Every segment the panel counts and discards beside the rules: the catalog links and each written Fans cell. */
const COUNTED = ["catalogs", ...fanWriteSegments] as const;
/** The word each is counted under, in the order shown; `tsc` refuses a written cell with no word. */
const STAGED_WORD: Record<(typeof COUNTED)[number], string> = {
  terminalDrops: "terminal drop",
  componentDrops: "component drop",
  catalogs: "catalog link",
  flows: "terminal flow",
  equipmentFlows: "unit flow",
  roles: "unit role",
};
/** proto: copied from losses-view.tsx (`StagedLosses`, reduced): each edit rule as applied → edit, the edit drops and unit statics with the fan they move, and discard. */
export function StagedRules({ priced, work }: { priced: Priced; work: LossesWork }) {
  const keys = Object.keys(priced.effective.rules).sort();
  const staged = new Map<string, number>(
    COUNTED.map((segment) => [segment, Object.keys(priced.effective[segment]).length]),
  );
  const counts = Object.entries(STAGED_WORD).flatMap(([segment, word]) => {
    const count = staged.get(segment) ?? 0;
    return count ? [`${count} ${word}${count === 1 ? "" : "s"}`] : [];
  });
  const discard = () => {
    const doc = work.doc;
    if (!doc) return;
    void work.write(
      (["rules", ...COUNTED] as const).flatMap((segment) =>
        Object.entries(doc[segment] ?? {}).flatMap(([key, cell]) =>
          cell?.edit ? cellPatches([segment], key, cell, { kind: "clear" }) : [],
        ),
      ),
    );
  };
  if (!keys.length && !counts.length) return <p className="text-ink-2 t-small">None edit</p>;
  return (
    <div className="flex flex-col gap-0.5 t-small" data-e-edit="">
      {keys.map((key) => {
        const rule = ruleByKey(key) ?? LOSS_RULES[0]!;
        return (
          <div key={key} className="flex flex-wrap items-baseline gap-x-3" data-edit-rule={key}>
            <span>
              {rule.family} : {rule.type}
              {rule.cond ? <span className="text-ink-2"> · {rule.cond}</span> : null}
            </span>
            <ValueDiff
              from={appliedTableOf(priced, key)}
              to={priced.effective.rules[key]!.table.toUpperCase()}
            />
          </div>
        );
      })}
      {counts.length ? <div>{counts.join(" · ")}</div> : null}
      <div className="flex items-baseline gap-2">
        <Button
          label="Discard every edit rule, drop, catalog link, flow and role"
          onClick={discard}
        >
          discard
        </Button>
      </div>
    </div>
  );
}
