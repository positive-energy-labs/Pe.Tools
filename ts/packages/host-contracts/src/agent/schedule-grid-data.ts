import { z } from "zod";

/**
 * A measured cell's staged rung: the number as Revit rendered it in the column's display unit, and
 * that unit's own spelling. Both go to `schedule.cells.apply` as its `value` and `unit`, and the
 * cell draws "`value` `unit`" — one rendering rule, so what is reviewed is what is applied. The
 * text the person typed is not kept (ruling 2026-09-22).
 */
export const measuredValueSchema = z.object({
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

/* ── Snapshot (revit.detail.schedules, Rows + includeBindings) ─────────────── */

const scheduleColumnSchema = z.object({
  columnNumber: z.number().int(),
  headerText: z.string(),
  fieldName: z.string(),
  isCalculated: z.boolean().default(false),
  isCombinedParameter: z.boolean().default(false),
  /** The field's declared spec, as `revit.detail.schedules` sends it (`dataTypeId` is the TypeId). */
  parameter: z
    .object({ definition: z.object({ dataTypeId: z.string().nullish() }).nullish() })
    .nullish(),
});

/**
 * One native parameter behind a rendered cell: the reviewed evidence `schedule.cells.apply` compares
 * inside its transaction. Every field is required; `hasValue` keeps unset apart from stored zero/empty.
 */
const scheduleCellBindingTargetSchema = z.object({
  elementId: z.number().int(),
  parameterId: z.number().int(),
  parameterName: z.string().nullish(),
  storageType: z.string(),
  isReadOnly: z.boolean(),
  hasValue: z.boolean(),
  rawValue: z.string().nullable(),
  elementLabel: z.string().nullish(),
  uniqueId: z.string().nullish(),
  scope: z.string().nullish(),
  displayValue: z.string().nullish(),
});

/** The write surface behind one rendered cell — the reviewed binding push hands back unchanged. */
const scheduleCellBindingSchema = z.object({
  columnNumber: z.number().int(),
  targetElementIds: z.array(z.number().int()).default([]),
  parameterName: z.string().nullish(),
  parameterId: z.number().int().nullish(),
  storageType: z.string(),
  rawValue: z.string().nullish(),
  displayValue: z.string().nullish(),
  isTypeParameter: z.boolean().default(false),
  isEditable: z.boolean().default(false),
  /** Why the cell is not writable (None when it is). */
  blocker: z.string().default("None"),
  hasMixedValues: z.boolean().default(false),
  /** Required: a capture without per-target evidence cannot arm a push. */
  targets: z.array(scheduleCellBindingTargetSchema),
  /** The unit this column renders, when it measures anything. */
  displayUnit: measuredDisplayUnitSchema.nullish(),
});

const scheduleRowSchema = z.object({
  rowNumber: z.number().int(),
  kind: z.string().default("Data"),
  values: z.array(z.string()).default([]),
  subjectIds: z.array(z.number().int()).default([]),
  bindings: z.array(scheduleCellBindingSchema).default([]),
});

export const scheduleGridSnapshotSchema = z.object({
  scheduleId: z.number().int(),
  scheduleUniqueId: z.string().nullish(),
  scheduleName: z.string(),
  documentTitle: z.string().nullish(),
  columns: z.array(scheduleColumnSchema),
  rows: z.array(scheduleRowSchema),
  truncated: z.boolean().default(false),
  takenAt: z.string().nullish(),
});
