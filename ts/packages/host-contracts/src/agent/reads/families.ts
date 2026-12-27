import { z } from "zod";
import type { RevitDetailParameterValues } from "../../../generated/host-ops.generated.ts";
import { nativeResponseDefinitionSchema, nativeResponseSchema } from "../../native-schemas.ts";
import { documentReadTargetSchema } from "../target.ts";
import {
  familiesObservationSchema,
  familiesRouteState,
  familyCellValueSchema,
} from "../families.ts";
import { measuredDisplayUnitSchema } from "../schedule-grid-data.ts";
import { contract } from "../handle.ts";

const parameterIdentitySchema =
  nativeResponseDefinitionSchema<RevitDetailParameterValues.Res.ParameterIdentity>(
    "revit.detail.parameter-values",
    "ParameterIdentity",
  );

export const loadedFamilyCellSchema = z.object({
  scope: z.enum(["type", "instance"]),
  parameterId: z.int(),
  rawValue: z.string().nullable(),
  isReadOnly: z.boolean(),
  hasValue: z.boolean(),
  displayValue: z.string().nullable(),
  displayUnit: measuredDisplayUnitSchema.nullable(),
  specTypeId: z.string().nullable(),
  identity: parameterIdentitySchema.nullable().optional(),
});
export type LoadedFamilyCell = z.output<typeof loadedFamilyCellSchema>;

const familyTypeValuesSchema = z.object({
  key: z.string(),
  familyId: z.number(),
  familyUniqueId: z.string(),
  familyName: z.string(),
  categoryName: z.string(),
  typeId: z.number(),
  typeUniqueId: z.string(),
  typeName: z.string(),
  placedInstanceCount: z.number(),
  typeCount: z.number(),
  values: z.record(z.string(), z.string()),
  cells: z.record(z.string(), loadedFamilyCellSchema),
});
const familyFactsSchema = z.object({
  scopes: z.record(
    z.string(),
    z.enum(["Unresolved", "Family", "FamilyAndProjectBinding", "ProjectBindingOnly"]),
  ),
  formulas: z.record(z.string(), z.enum(["None", "Present", "NotApplicable", "Unknown"])),
  storageTypes: z.record(z.string(), familyCellValueSchema.shape.storageType.optional()),
  displayUnits: z.record(z.string(), measuredDisplayUnitSchema.nullable()).optional(),
  yesNos: z.record(z.string(), z.boolean()).optional(),
});
const familyParamColumnSchema = z.object({
  key: z.string(),
  name: z.string(),
  kind: z.enum([
    "Unknown",
    "FamilyParameter",
    "SharedParameter",
    "ProjectParameter",
    "ProjectSharedParameter",
  ]),
  isInstance: z.boolean(),
  isBuiltIn: z.boolean(),
  isProjectOnly: z.boolean(),
  familyCount: z.number(),
  yesNo: z.boolean().optional(),
  displayUnit: measuredDisplayUnitSchema.nullable().optional(),
});
export type TypeValues = z.output<typeof familyTypeValuesSchema>;
export type TypeRow = TypeValues & z.output<typeof familyFactsSchema>;
export type ParamColumn = z.output<typeof familyParamColumnSchema>;
const familyPivotRowSchema = z.object({
  key: z.string(),
  name: z.string(),
  kind: z.string(),
  families: z.number(),
  filled: z.number(),
  present: z.number(),
  filledByFamily: z.record(z.string(), z.number()),
});
const familyPivotFamilySchema = z.object({
  familyId: z.number(),
  familyUniqueId: z.string(),
  name: z.string(),
  category: z.string(),
  types: z.number(),
  placed: z.number(),
  params: z.number(),
});
export type PivotRow = z.output<typeof familyPivotRowSchema>;
export type PivotFamily = z.output<typeof familyPivotFamilySchema>;
export const familiesViewData = z.object({
  familiesWork: familiesRouteState.schema,
  observation: familiesObservationSchema.omit({ result: true }).nullable(),
  catalog: nativeResponseSchema("revit.catalog.loaded-families"),
  categories: z.array(z.string()),
  outcomes: z.array(
    z.object({ id: z.string(), kind: z.enum(["error", "advisory"]), message: z.string() }),
  ),
  rows: z.array(familyTypeValuesSchema),
  facts: z.record(z.string(), familyFactsSchema),
  params: z.array(familyParamColumnSchema),
  pivotRows: z.array(familyPivotRowSchema),
  pivotFamilies: z.array(familyPivotFamilySchema),
  activeReadId: z.string().nullable(),
  editRefusal: z.string().nullable(),
});

export const view = contract("families.view", {
  input: z.object({ target: documentReadTargetSchema }),
  data: familiesViewData,
  uses: ["revit.catalog.loaded-families"],
  keyedBy: { pivotFamilies: { kind: "UniqueId" } },
});
