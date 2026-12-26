import { z } from "zod";
import type { RevitDetailParameterValues } from "../../generated/host-ops.generated.ts";
import { nativeResponseDefinitionSchema } from "../native-schemas.ts";

export const measuredValueSchema = z.object({
  value: z.string(),
  unit: z.string(),
  display: z.string().optional(),
});
export type MeasuredValue = z.infer<typeof measuredValueSchema>;

const unitLabel = (unit: string): string => {
  const name = /^autodesk\.unit\.unit:([^-]+)-[\d.]+$/.exec(unit)?.[1];
  if (!name) return unit;
  return name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
};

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

export const measuredDisplayUnitSchema = z.object({
  specTypeId: z.string(),
  typeId: z.string().nullish(),
  label: z.string().nullish(),
  symbol: z.string().nullish(),
  refusal: z.string().nullish(),
});
export type MeasuredDisplayUnit = z.infer<typeof measuredDisplayUnitSchema>;

const scheduleColumnSchema = z.object({
  columnNumber: z.number().int(),
  headerText: z.string(),
  fieldName: z.string(),
  isCalculated: z.boolean().default(false),
  isCombinedParameter: z.boolean().default(false),
  parameter: z
    .object({ definition: z.object({ dataTypeId: z.string().nullish() }).nullish() })
    .nullish(),
});

export const parameterTargetSchema =
  nativeResponseDefinitionSchema<RevitDetailParameterValues.Res.ParameterTarget>(
    "revit.detail.parameter-values",
    "ParameterTarget",
  );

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
  blocker: z.string().default("None"),
  hasMixedValues: z.boolean().default(false),
  targets: z.array(parameterTargetSchema),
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
