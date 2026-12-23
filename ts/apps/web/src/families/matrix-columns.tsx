import {
  authorLabel,
  familyCellKey,
  showFamilyCell,
  type FamilyCellAddress,
  type FamilyCellState,
  type FamilyCellValue,
  type MeasuredDisplayUnit,
} from "@pe/host-contracts/agent";
import type { GridCellData } from "@pe/ui/grid";
import { List, useCollection } from "@pe/ui/list";
import type { MeasuredAnswer } from "#/host/measured-parse";
import type { Refusal } from "#/route/refusal";

import type { TypeRow, ParamColumn } from "@pe/host-contracts/agent/reads/families";
export type { TypeRow, ParamColumn } from "@pe/host-contracts/agent/reads/families";

type ProposeFamilyCell = (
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

async function valueOf(
  text: string,
  storageType: FamilyCellValue["storageType"],
  measured: ((text: string) => Promise<MeasuredAnswer>) | null,
  unit: MeasuredDisplayUnit | null | undefined,
): Promise<FamilyCellValue | string> {
  const typed = text.trim();
  if (measured) {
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

function YesNo(p: { label: string; choose: (text: string) => void }) {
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

export interface FamilyCellEdit {
  cells: Readonly<Record<string, FamilyCellState>>;
  propose: ProposeFamilyCell;
  parse?: (unit: MeasuredDisplayUnit | null | undefined, text: string) => Promise<MeasuredAnswer>;
  readOnly: boolean;
}

const addressOf = (row: TypeRow, col: ParamColumn): FamilyCellAddress => ({
  familyName: row.familyName,
  typeName: row.typeName,
  parameter: col.name,
});
const yesNoOf = (row: TypeRow, col: ParamColumn) => (row.yesNos ? row.yesNos[col.key] : col.yesNo);
const unitOf = (row: TypeRow, col: ParamColumn) =>
  row.displayUnits ? row.displayUnits[col.key] : col.displayUnit;

export function paramCell(row: TypeRow, col: ParamColumn, edit: FamilyCellEdit): GridCellData {
  const scope = row.scopes[col.key];
  if (!scope || scope === "Unresolved")
    return { value: "∅", hint: "parameter absent from this type", editable: false };
  const current = row.values[col.key] ?? "";
  if (edit.readOnly)
    return { value: current.trim() ? current : "blank", hint: "saved type value", editable: false };
  const staged = edit.cells[familyCellKey(addressOf(row, col))]?.edit;
  const reason = cellReason(row, col.key, col.isInstance);
  const editable = patchable(row, col.key);
  if (!editable && !staged) return { value: current || "—", hint: reason, editable: false };
  return {
    value: staged ? showFamilyCell(staged.value) : current,
    stagedBy: staged ? (staged.by ?? "human") : undefined,
    editable: editable && !unitLock(unitOf(row, col)),
    hint: staged
      ? `${authorLabel[staged.by]} staged this. Nothing has reached Revit.`
      : (unitLock(unitOf(row, col)) ?? reason),
    pick: yesNoOf(row, col)
      ? (choose) => <YesNo label={`${col.name} (Yes/No)`} choose={choose} />
      : undefined,
  };
}

export async function commitParamCell(
  row: TypeRow,
  col: ParamColumn,
  text: string,
  { propose, parse }: FamilyCellEdit,
): Promise<string | null> {
  const current = row.values[col.key] ?? "";
  const storageType = row.storageTypes[col.key]!;
  const unit = unitOf(row, col);
  const value =
    text === current
      ? null
      : yesNoOf(row, col)
        ? { value: text, storageType }
        : await valueOf(text, storageType, unit && parse ? (t) => parse(unit, t) : null, unit);
  if (typeof value === "string") return value;
  return (await propose(addressOf(row, col), value, current))?.message ?? null;
}
