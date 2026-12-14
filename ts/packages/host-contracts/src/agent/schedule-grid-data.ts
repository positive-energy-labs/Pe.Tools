import { z } from "zod";

/**
 * A measured cell's staged rung: the number as Revit rendered it in the column's display unit, and
 * that unit's own spelling. Both go to `schedule.cells.apply` as its `value` and `unit`, and the
 * cell draws "`value` `unit`" — one rendering rule, so what is reviewed is what is applied. The
 * text the person typed is not kept (ruling 2026-09-22).
 */
const measuredValueSchema = z.object({
  value: z.string(),
  unit: z.string(),
  display: z.string().optional(),
});
export type MeasuredValue = z.infer<typeof measuredValueSchema>;

/** Forge unit ids are transport identities; display their unit name, never the namespace/version. */
const unitLabel = (unit: string): string => {
  const name = /^autodesk\.unit\.unit:([^-]+)-[\d.]+$/.exec(unit)?.[1];
  if (!name) return unit;
  return name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
};

/** The shared cell/review projection; formatted text never changes the stored value. */
export const showCellValue = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value === undefined) return "(absent)";
  if (
    value !== null &&
    typeof value === "object" &&
    "value" in value &&
    typeof value.value === "string"
  ) {
    const cell = value as { value: string; unit?: unknown; display?: unknown };
    return typeof cell.display === "string"
      ? cell.display
      : typeof cell.unit === "string"
        ? `${cell.value} ${unitLabel(cell.unit)}`
        : cell.value;
  }
  return JSON.stringify(value);
};

/**
 * That the column measures something, and the unit it renders, read from Revit with the binding
 * (`MeasuredDisplayUnit`): the schedule field's effective format, else the document's units for its
 * spec. Absent wherever nothing is measurable; present with a null `typeId` where it measures but
 * this document shows no unit — then the cell asks for one. `refusal` is Revit failing to answer, never
 * "not measured". `specTypeId` is what a parse must be told; `symbol || label` (symbol, else label;
 * empty counts as absent) is what the cell draws and stages.
 */
export const measuredDisplayUnitSchema = z.object({
  specTypeId: z.string(),
  typeId: z.string().nullish(),
  label: z.string().nullish(),
  symbol: z.string().nullish(),
  refusal: z.string().nullish(),
});
export type MeasuredDisplayUnit = z.infer<typeof measuredDisplayUnitSchema>;
