import {
  familyCellKey,
  showFamilyCell,
  type FamilyCellAddress,
  type FamilyCellState,
  type FamilyCellValue,
  type MeasuredDisplayUnit,
} from "@pe/host-contracts/agent";
import { List, useCollection } from "@pe/ui/list";
import { Cell, type Outcome } from "@pe/ui/write";
import type { MeasuredAnswer } from "#/host/measured-parse";
import type { Refusal } from "#/route/refusal";

import type {
  TypeRow,
  ParamColumn,
} from "../../../../packages/host-contracts/src/agent/families-read";
export type {
  TypeRow,
  ParamColumn,
} from "../../../../packages/host-contracts/src/agent/families-read";

export type ProposeFamilyCell = (
  address: FamilyCellAddress,
  value: FamilyCellValue | null,
  current: string,
) => Promise<Refusal | null>;

const YES_NO = ["Yes", "No"] as const;
const NO_UNIT =
  "Revit did not report this measured parameter's display unit, so this cell cannot be edited.";
const unitWord = (unit: MeasuredDisplayUnit) => unit.symbol || unit.label || null;
const unitLock = (unit: MeasuredDisplayUnit | null | undefined): string | null =>
  unit && (!unit.typeId || unit.refusal) ? (unit.refusal ?? NO_UNIT) : null;
const refused = (text: string): Outcome => ({ kind: "refused", text });

/** A value nobody may type into; its reason is a hint. Mono reads at ink-2 at the quietest (ground's guard). */
export const ReadCell = (p: { value: string; reason?: string; className?: string }) => (
  <span
    data-hint={p.reason}
    className={`block min-w-0 truncate px-1 font-mono ${p.className ?? ""}`}
  >
    {p.value}
  </span>
);

/**
 * Whether a patch can express a change to this cell — the one thing that decides if it is editable.
 * A patch writes `types.<typeName>.<parameter>` on the family document, so an unresolved parameter
 * (not on this family), a project binding (the value lives on instances, not in the family) and a
 * formula-driven parameter (the family computes it) are all outside what a patch can say.
 */
function patchable(row: TypeRow, key: string): boolean {
  const scope = row.scopes[key];
  const storageType = row.storageTypes[key];
  return (
    Boolean(scope) &&
    (storageType === "String" || storageType === "Integer" || storageType === "Double") &&
    scope !== "Unresolved" &&
    scope !== "ProjectBindingOnly" &&
    row.formulas[key] !== "Present"
  );
}

/** What a cell's value MEANS — its hint, so a read-only cell still explains itself. */
function cellReason(row: TypeRow, key: string, instance: boolean): string {
  const scope = row.scopes[key];
  if (!scope || scope === "Unresolved")
    return "This parameter does not exist on this family, so there is nothing to read and nothing a profile could change here.";
  if (scope === "ProjectBindingOnly")
    return "Bound at the PROJECT, not owned by the family. The value lives on placed instances; editing the family will not move it.";
  if (row.formulas[key] === "Present")
    return "Driven by a formula inside the family — the number shown is what the formula resolved to for this type, not an authored value.";
  if (row.storageTypes[key] === "ElementId")
    return "This value refers to a Revit element. A typed name or ID cannot safely select that element here.";
  if (!row.storageTypes[key] || row.storageTypes[key] === "None")
    return "This parameter has no declared writable storage type.";
  const what = instance
    ? `the INSTANCE DEFAULT this type hands every instance placed from it`
    : `this type's authored value`;
  const observed = row.values[key] ? ` — ${row.values[key]}` : " — blank";
  return `Type "${row.typeName}" of ${row.familyName}: ${what}${observed} currently. Type to stage your value; type the model value back to clear it. Plan generates the spec from staged values only.`;
}

/** Typed text as the patch's value, or the reason it cannot be one (decided before anything is called). */
async function valueOf(
  text: string,
  storageType: FamilyCellValue["storageType"],
  measured: ((text: string) => Promise<MeasuredAnswer>) | null,
  unit: MeasuredDisplayUnit | null | undefined,
): Promise<FamilyCellValue | string> {
  const typed = text.trim();
  if (measured) {
    // A bare number stages with the column's unit and calls nothing; anything else is Revit's to read.
    if (typed === "") return "blank commits nothing — a cleared cell is not zero";
    if (unit?.refusal) return unit.refusal;
    const bare = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(typed);
    if (bare && !/fractionalInches/i.test(unit?.typeId ?? "")) {
      const word = unit ? unitWord(unit) : null;
      return word ? { value: typed, unit: word, storageType } : NO_UNIT;
    }
    const answer = await measured(typed);
    if (answer == null) return "The family reading changed; type it again";
    return "refusal" in answer ? answer.refusal : { ...answer, storageType };
  }
  if (storageType === "String") return { value: text, storageType };
  const number = Number(typed);
  const valid =
    storageType === "Integer"
      ? /^[+-]?\d+$/.test(typed) && number >= -2147483648 && number <= 2147483647
      : typed !== "" && Number.isFinite(number);
  if (!valid)
    return storageType === "Integer"
      ? "Enter a whole number within the Revit integer range."
      : "Enter a finite number.";
  return { value: typed, storageType };
}

/** Yes and No from list's collection, inside the cell's own picker. */
function YesNo(p: { label: string; choose: (v: unknown) => void }) {
  const of = useCollection({
    nodes: YES_NO.map((item) => ({ key: item, item })),
    text: (c) => c,
    onPick: p.choose,
  });
  return (
    <div className="w-40">
      <List of={of} label={p.label} row={(c) => ({ title: c })} />
    </div>
  );
}

/**
 * One parameter cell as write's `Cell`: the staged edit in Work (bold; Pea's in the pea tone), the
 * reading's value as its model, a lock with its reason. Typing the model value back clears the stage.
 */
export function ParamCell({
  row,
  col,
  cells,
  propose,
  parse,
  onEnter,
}: {
  row: TypeRow;
  col: ParamColumn;
  cells: Readonly<Record<string, FamilyCellState>>;
  propose: ProposeFamilyCell;
  parse?: (unit: MeasuredDisplayUnit | null | undefined, text: string) => Promise<MeasuredAnswer>;
  /** Enter after a commit: the grid moves down from this input. */
  onEnter: (input: Element | null) => void;
}) {
  // Identity by NAME (ruling, msg-authority-family-identity): a cell keys on the family's
  // name, never its element id, which Revit reissues on every reload.
  const address = { familyName: row.familyName, typeName: row.typeName, parameter: col.name };
  const edit = cells[familyCellKey(address)]?.edit;
  const current = row.values[col.key] ?? "";
  const reason = cellReason(row, col.key, col.isInstance);
  const yesNo = row.yesNos ? row.yesNos[col.key] : col.yesNo;
  const displayUnit = row.displayUnits ? row.displayUnits[col.key] : col.displayUnit;
  const storageType = row.storageTypes[col.key]!;
  const editable = patchable(row, col.key);
  if (!editable && !edit) {
    const scope = row.scopes[col.key];
    /* A project binding and a formula are FACTS about where a value lives, not alarms: quiet ink,
       italic for the binding, ink-2 for the formula; no meaning role. */
    return (
      <ReadCell
        value={!scope || scope === "Unresolved" ? "" : current || "—"}
        reason={reason}
        className={
          scope === "ProjectBindingOnly"
            ? "text-ink-2 italic"
            : row.formulas[col.key] === "Present"
              ? "text-ink-2"
              : ""
        }
      />
    );
  }
  const commit = async (typed: unknown) => {
    const text = String(typed);
    if (text === current)
      return propose(address, null, current).then((r) => r && refused(r.message));
    const value = yesNo
      ? { value: text, storageType }
      : await valueOf(
          text,
          storageType,
          displayUnit && parse ? (t) => parse(displayUnit, t) : null,
          displayUnit,
        );
    if (typeof value === "string") return refused(value);
    return propose(address, value, current).then((r) => r && refused(r.message));
  };
  return (
    <span
      data-hint={
        edit
          ? `${edit.by === "pea" ? "Pea" : "You"} staged this. Nothing has reached Revit.`
          : reason
      }
      className="min-w-0 flex-1"
    >
      <Cell
        label={`${row.familyName} / ${row.typeName} / ${col.name}`}
        value={edit ? showFamilyCell(edit.value) : current}
        model={current}
        staged={edit ? (edit.by ?? "human") : undefined}
        placeholder={edit ? current : undefined}
        locked={!editable ? reason : unitLock(displayUnit)}
        commit={commit}
        onNavigate={(key) => key === "Enter" && onEnter(document.activeElement)}
        pick={
          yesNo ? (choose) => <YesNo label={`${col.name} (Yes/No)`} choose={choose} /> : undefined
        }
      />
    </span>
  );
}
