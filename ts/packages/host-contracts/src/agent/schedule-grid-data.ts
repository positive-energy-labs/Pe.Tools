import { z } from "zod";
import type { RevitDetailParameterValues } from "../../generated/host-ops.generated.ts";
import { nativeResponseDefinitionSchema } from "../native-schemas.ts";

export { measuredValueSchema } from "./canonical-target.ts";

export const measuredDisplayUnitSchema = z.object({
  specTypeId: z.string(),
  typeId: z.string().nullish(),
  label: z.string().nullish(),
  symbol: z.string().nullish(),
  refusal: z.string().nullish(),
});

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

export const parameterTypeReachSchema =
  nativeResponseDefinitionSchema<RevitDetailParameterValues.Res.ParameterTypeReach>(
    "revit.detail.parameter-values",
    "ParameterTypeReach",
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
  blockerReason: z.string().nullish(),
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
  types: z.array(parameterTypeReachSchema).optional(),
  truncated: z.boolean().default(false),
  takenAt: z.string().nullish(),
});
