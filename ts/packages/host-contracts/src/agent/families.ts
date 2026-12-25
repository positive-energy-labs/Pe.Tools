import { z } from "zod";
import { nativeResponseSchema } from "../decoders.ts";
import { authorSchema } from "./author.ts";
import { documentChangeSpanSchema, documentKeySchema, documentMarkSchema } from "./document-key.ts";
import { familiesReadProgressSchema } from "./families-progress.ts";
import { workKeySchema, type RouteStateSpec } from "./route-state.ts";
import { showCellValue } from "./schedule-grid-data.ts";
import { decode, subjectCode, type SubjectRefCode } from "./subject-ref.ts";
import { writeIntentSchema } from "./write-intent.ts";
export { familiesReadProgressSchema } from "./families-progress.ts";

import { draftCellSchema } from "./draft.ts";

import { podDraftSourceSchema, podMemberSourceSchema } from "./settings.ts";

export const diagnosticSchema = z.object({
  code: z.string(),
  path: z.string(),
  message: z.string(),
  suggestion: z.string().nullish(),
});
export const revitDataIssueSchema = z.object({
  code: z.string(),
  severity: z.enum(["Info", "Warning", "Error"]),
  message: z.string(),
  familyName: z.string().nullish(),
  typeName: z.string().nullish(),
  parameterName: z.string().nullish(),
});
const changeSchema = z.object({
  section: z.string(),
  key: z.string(),
  kind: z.string(),
  mappedFrom: z.string().nullish(),
  before: z.json(),
  after: z.json(),
});
export const ffPlanEntrySchema = z.object({
  familyId: z.number().nullish(),
  familyName: z.string(),
  planHash: z.string(),
  changes: z.array(changeSchema),
  runEffects: z.array(z.string()),
  refusals: z.array(diagnosticSchema),
  warnings: z.array(revitDataIssueSchema),
});
export type FfPlanEntry = z.infer<typeof ffPlanEntrySchema>;
export const ffReceiptSchema = z.object({
  familyId: z.number(),
  familyName: z.string(),
  success: z.boolean(),
  converged: z.boolean(),
  error: z.string().nullish(),
  planHash: z.string().nullish(),
  residue: z.array(changeSchema),
  errors: z.array(z.string()),
  artifactDirectory: z.string().nullish(),
});

export const familyExecutionOptionsSchema = z
  .object({
    singleTransaction: z.boolean().optional(),
    optimizeTypeOperations: z.boolean().optional(),
    enableCollectors: z.boolean().optional(),
    suppressWarnings: z.boolean().optional(),
  })
  .strict();

export const appliedScopeSchema = z.object({
  categoryNames: z.array(z.string()),
  familyNames: z.array(z.string()),
  placementScope: z.enum(["AllLoaded", "PlacedOnly", "UnplacedOnly"]),
});
export type AppliedFilter = z.infer<typeof appliedScopeSchema>;
const FAMILY_CATALOG_LIMIT = 5000;

export const familyCatalogRequest = (scope: AppliedFilter) => ({
  filter: scope,
  projection: { view: "Rows" as const },
  budget: { maxEntries: FAMILY_CATALOG_LIMIT, maxSamplesPerEntry: FAMILY_CATALOG_LIMIT },
});

export type FamiliesRefusalCode =
  | "unknown-family"
  | "no-scope"
  | "not-in-work"
  | "unknown-family-type"
  | "scope-truncated"
  | "scope-unresolved"
  | "types-truncated"
  | "document-unavailable"
  | "catalog-unreachable";
export type FamiliesRefusal = {
  ok: false;
  kind: "refused";
  code: FamiliesRefusalCode;
  cells?: FamilyCellAddress[];
  families?: string[];
  agentHint: string;
};

export function familyCatalogProblem(catalog: {
  summary: { truncated: boolean };
  families: readonly { familyName: string; typeCount?: number; types: readonly unknown[] }[];
  issues?: readonly { message: string }[];
}): { code: FamiliesRefusalCode; message: string; families?: string[] } | null {
  if (catalog.summary.truncated)
    return {
      code: "scope-truncated",
      message: `the scope resolves more than ${FAMILY_CATALOG_LIMIT} families; narrow it`,
    };
  if (!catalog.families.length)
    return {
      code: "scope-unresolved",
      message: `scope resolved to no loaded families: ${catalog.issues?.map((issue) => issue.message).join("; ") || "no loaded family matches it"}`,
    };
  const short = catalog.families.find(
    (family) => family.typeCount != null && family.types.length < family.typeCount,
  );
  return short
    ? {
        code: "types-truncated",
        message: `the catalog listed ${short.types.length} of ${short.typeCount} types of "${short.familyName}"`,
        families: [short.familyName],
      }
    : null;
}

export const familyCellValueSchema = z
  .object({
    value: z.string(),
    unit: z.string().min(1).optional(),
    display: z.string().optional(),
    storageType: z.enum(["String", "Integer", "Double", "ElementId", "None"]),
  })
  .strict();
export type FamilyCellValue = z.infer<typeof familyCellValueSchema>;

export const showFamilyCell = (value: unknown): string => {
  const cell = familyCellValueSchema.parse(value);
  return showCellValue(cell);
};
const familyCellStateSchema = draftCellSchema(familyCellValueSchema);
export type FamilyCellState = z.infer<typeof familyCellStateSchema>;

export interface FamilyCellAddress {
  familyName: string;
  typeName: string;
  parameter: string;
}

export const familyCellKey = ({
  familyName,
  typeName,
  parameter,
}: FamilyCellAddress): SubjectRefCode =>
  subjectCode({ keyKind: "name", key: [familyName, typeName], sub: { field: parameter } });

export const familyCellAddress = (key: string): FamilyCellAddress => {
  const ref = decode(key);
  if (!ref.ok) throw Error(`a family cell key is a SubjectRef: ${ref.reason}`);
  const { value } = ref;
  if (
    value.keyKind !== "name" ||
    value.key.length !== 2 ||
    !value.key[0] ||
    !value.sub ||
    !("field" in value.sub) ||
    value.source !== undefined ||
    value.placement !== undefined
  )
    throw Error("a family cell key is name:[family,type]#field:<parameter>");
  return { familyName: value.key[0], typeName: value.key[1]!, parameter: value.sub.field };
};

const familyCellKeySchema = z.string().refine(
  (key) => {
    try {
      return familyCellKey(familyCellAddress(key)) === key;
    } catch {
      return false;
    }
  },
  { error: "a family cell key is the SubjectRef name:[family,type]#field:<parameter>" },
);

const familyFilterCellSchema = draftCellSchema(appliedScopeSchema).strict();

const familyPatchSchema = z.looseObject({
  $schema: z.string().endsWith("/schemas/settings/FamilyFoundry/patches.json"),
  patch: z.looseObject({}),
});
const isFamilyPatch = ({ content }: { content: string }): boolean => {
  try {
    return familyPatchSchema.safeParse(JSON.parse(content)).success;
  } catch {
    return false;
  }
};
const familiesPatchSourceSchema = z.union(
  [
    podMemberSourceSchema.strict(),
    podDraftSourceSchema
      .strict()
      .refine(isFamilyPatch, "Supply JSON for the native Family Foundry patches schema"),
  ],
  "Supply a saved Pod file as { pod, path, sha256 }, or a draft as { pod?, path, content }",
);
const familiesPatchCellSchema = draftCellSchema(familiesPatchSourceSchema).strict();

export const exclusionAuthorSchema = authorSchema;

const familiesDocumentSchema = z
  .object({
    writeIntent: writeIntentSchema.optional(),
    scope: familyFilterCellSchema.default({}),
    excluded: z
      .record(
        z.string().regex(/\D/, "an exclusion key is a family name, never an element id"),
        z.object({ by: exclusionAuthorSchema }).strict(),
      )
      .default({})
      .meta({ title: "excluded families" }),
    cells: z.record(familyCellKeySchema, familyCellStateSchema).default({}),
    patch: familiesPatchCellSchema.default({}),
    executionOptions: familyExecutionOptionsSchema.optional().meta({ title: "execution options" }),
    pod: z.string().min(1).optional().meta({ title: "Pod" }),
    takenAt: z.string().nullable().default(null).meta({ title: "capture time", internal: true }),
  })
  .strict();
export type FamiliesRouteDocument = z.infer<typeof familiesDocumentSchema>;

export const stagedFilter = (doc: FamiliesRouteDocument): AppliedFilter | null =>
  doc.scope.edit?.value ?? null;

export const familiesRouteState = {
  route: "families" as const,
  title: "Families",
  finds: [
    "set",
    "change",
    "parameter",
    "parameters",
    "value",
    "values",
    "type",
    "types",
    "family",
    "families",
    "propose",
  ],
  description:
    'Shared Family Foundry Work. Set scope.edit to {value:{categoryNames,familyNames,placementScope}}. Set cells.<key>.edit for the SubjectRef key name:["<familyName>","<typeName>"]#field:<parameter> (reserved % : ~ @ # / escaped as %xx) from scopeTypes, or patch.edit for exact native patch source bytes or a saved Pod file by { pod, path, sha256 }. Either author may replace or clear staged edits (last writer wins) and exclusions at the expected Work revision. Apply plans/checks/writes/readbacks the submitted edits; native patch and per-type edits are mutually exclusive.',
  scopeKind: "document",
  schema: familiesDocumentSchema,
} satisfies RouteStateSpec<typeof familiesDocumentSchema>;

export const familiesObservationSchema = z.object({
  id: z.string(),
  work: workKeySchema,
  document: documentKeySchema,
  documentMark: documentMarkSchema.optional(),
  documentTitle: z.string().optional(),
  filter: appliedScopeSchema,
  capturedAt: z.string(),
  completedAt: z.string(),
  envelope: z.object({ revision: z.number().int() }).optional(),
  progress: familiesReadProgressSchema.optional(),
  readback: z
    .object({
      sourceId: z.string(),
      verifiedFamilies: z.array(z.object({ name: z.string(), at: z.string() })),
    })
    .optional(),
  reuse: z
    .object({
      from: z.string(),
      through: documentChangeSpanSchema,
      verdict: z.literal("Unaffected"),
    })
    .optional(),
  phases: z
    .object({
      check: z.int().nonnegative(),
      prepare: z.int().nonnegative(),
      extract: z.int().nonnegative(),
      matrix: z.int().nonnegative(),
    })
    .optional(),
  result: nativeResponseSchema("revit.matrix.loaded-families"),
});
export const familiesObservationSummarySchema = familiesObservationSchema
  .omit({ result: true })
  .extend({ familyCount: z.number(), typeCount: z.number(), issueCount: z.number() });
export type FamiliesObservation = z.output<typeof familiesObservationSchema>;
