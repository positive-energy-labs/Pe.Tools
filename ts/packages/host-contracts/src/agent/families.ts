import { documentEpochSchema } from "./command.ts";
import { documentKeySchema } from "./document-key.ts";
import { authorSchema } from "./author.ts";
import { nativeResponseSchema } from "../decoders.ts";
import { z } from "zod";
import { familiesReadProgressSchema } from "./families-progress.ts";
import { workKeySchema } from "./route-state.ts";
import { type RouteStateSpec } from "./route-state.ts";
import { showCellValue } from "./schedule-grid-data.ts";
import { writeIntentSchema } from "./write-intent.ts";
import { decode, subjectCode, type SubjectRefCode } from "./subject-ref.ts";
export { familiesReadProgressSchema, type FamiliesReadProgress } from "./families-progress.ts";

import { draftCellSchema } from "./draft.ts";

import { podDraftSourceSchema } from "./settings.ts";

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
  /** The id the name resolved to at plan; null when the name refused (no loaded family, ambiguous, not editable). */
  familyId: z.number().nullish(),
  familyName: z.string(),
  planHash: z.string(),
  changes: z.array(changeSchema),
  runEffects: z.array(z.string()),
  refusals: z.array(diagnosticSchema),
  warnings: z.array(revitDataIssueSchema),
});
export type FfPlanEntry = z.infer<typeof ffPlanEntrySchema>;
type FamilyPlanDecisionEntry = {
  familyId?: number | null;
  familyName: string;
  planHash: string;
  changes: readonly unknown[];
  runEffects: readonly unknown[];
  refusals: readonly unknown[];
};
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
export type FfReceipt = z.infer<typeof ffReceiptSchema>;

/** What `families.capture` saw, per family, beside the members it filed; a failure files nothing. */
export const familiesCaptureEvidenceSchema = z.object({
  diagnostics: z.array(diagnosticSchema),
  families: z.array(
    z.object({
      familyId: z.number(),
      familyName: z.string().nullish(),
      success: z.boolean(),
      coverage: z.record(z.string(), z.string()).default({}),
      unmodeledCount: z.number().default(0),
      issues: z.array(revitDataIssueSchema).default([]),
      error: z.string().nullish(),
      /** The capture's run folder (`output/<runId>`); its `unmodeled.json` holds the facts. */
      run: z.string().nullish(),
    }),
  ),
});
export type FamiliesCaptureEvidence = z.infer<typeof familiesCaptureEvidenceSchema>;

export const familyExecutionOptionsSchema = z
  .object({
    singleTransaction: z.boolean().optional(),
    optimizeTypeOperations: z.boolean().optional(),
    enableCollectors: z.boolean().optional(),
    suppressWarnings: z.boolean().optional(),
  })
  .strict();
export type FamilyExecutionOptions = z.infer<typeof familyExecutionOptionsSchema>;

export const appliedScopeSchema = z.object({
  categoryNames: z.array(z.string()),
  familyNames: z.array(z.string()),
  placementScope: z.enum(["AllLoaded", "PlacedOnly", "UnplacedOnly"]),
});
export type AppliedFilter = z.infer<typeof appliedScopeSchema>;
/**
 * One page of the loaded-families catalog a scope may resolve to. The band's matrix and the host's
 * plan both read it at this budget, so they count the same families; more refuses rather than pages.
 */
export const FAMILY_CATALOG_LIMIT = 5000;

/**
 * The `revit.catalog.loaded-families` request that answers a scope's family names AND every type.
 * F-J1-12: the collector lists types only for a Rows/Full view, and caps them at 10 per family
 * unless the budget says otherwise; without both, every family reads typeless. Always filtered:
 * a filterless read is the whole document (M13-2).
 */
export const familyCatalogRequest = (scope: AppliedFilter) => ({
  filter: scope,
  projection: { view: "Rows" as const },
  budget: { maxEntries: FAMILY_CATALOG_LIMIT, maxSamplesPerEntry: FAMILY_CATALOG_LIMIT },
});

/**
 * Why the Families door refused a write: one code per refusal branch. The web draws the code and
 * its parts; `agentHint` is prose for Pea and is never parsed.
 */
export type FamiliesRefusalCode =
  | "unknown-family"
  | "no-scope"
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
  /** The cell keys refused, on `unknown-family-type`. */
  cells?: FamilyCellAddress[];
  /** The family names refused on scope-name and `types-truncated` refusals. */
  families?: string[];
  agentHint: string;
};

/** Why a scope's catalog cannot answer its families and types, or null when it can. */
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

/**
 * One proposed cell value on the `/families` audit: a family type's parameter cell and the value
 * someone proposes for it. Pea and a person write the same shape and are told apart by `by`. It is
 * authored Work, not a result — it survives a reload. The address is a family NAME, a type and the
 * EXACT Revit parameter name, because that is what a Family Foundry patch keys on
 * (`patch.types.<typeName>.<parameter>`). Never a family element id: every LoadFamily after an edit
 * replaces the Family element, so only the name is stable across applies.
 */
export const familyCellValueSchema = z
  .object({
    value: z.string(),
    unit: z.string().min(1).optional(),
    display: z.string().optional(),
    storageType: z.enum(["String", "Integer", "Double", "ElementId", "None"]),
  })
  .strict();
/** A family cell value; a measured one carries its unit to the patch as `{ value, unit }`. */
export type FamilyCellValue = z.infer<typeof familyCellValueSchema>;

/** The one word for a family cell: a measured value reads with its unit. */
export const showFamilyCell = (value: unknown): string => {
  const cell = familyCellValueSchema.parse(value);
  return showCellValue(cell);
};
export const familyCellStateSchema = draftCellSchema(familyCellValueSchema);
export type FamilyCellState = z.infer<typeof familyCellStateSchema>;

export interface FamilyCellAddress {
  familyName: string;
  typeName: string;
  parameter: string;
}

/** A cell is the SubjectRef `name:[family,type]#field:<parameter>` (ADR 0035 rule 2): the type is
 * part of the name tuple and the parameter is the sub. */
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

/** Only a declared numeric storage type permits numeric coercion; Text always preserves its bytes. */
export const patchValue = (
  text: string,
  storageType: FamilyCellValue["storageType"],
): string | number | boolean => {
  if (storageType === "Integer" && (text === "true" || text === "false")) return text === "true";
  if (
    (storageType === "Double" || storageType === "Integer") &&
    text.trim() !== "" &&
    Number.isFinite(Number(text))
  )
    return Number(text);
  return text;
};

/**
 * The patch member one family's staged cells generate, without its `$schema`, and the cell keys it
 * consumed. Web files it; the host proves a planned member is exactly this before a plan may retire
 * those cells. Null when the family has nothing staged.
 */
export function familyStagedPatch(
  cells: Record<string, FamilyCellState>,
  familyName: string,
): {
  familyName: string;
  spec: { select: { names: string[] }; patch: { types: Record<string, Record<string, unknown>> } };
  keys: string[];
} | null {
  const types: Record<string, Record<string, unknown>> = {};
  const keys: string[] = [];
  for (const [key, cell] of Object.entries(cells)) {
    const address = familyCellAddress(key);
    if (address.familyName !== familyName || !cell.edit) continue;
    const { value, unit, storageType } = cell.edit.value;
    (types[address.typeName] ??= {})[address.parameter] =
      unit === undefined ? patchValue(value, storageType) : { value, unit };
    keys.push(key);
  }
  return keys.length === 0
    ? null
    : { familyName, spec: { select: { names: [familyName] }, patch: { types } }, keys };
}

export const familyFilterCellSchema = draftCellSchema(appliedScopeSchema).strict();
export type FamilyFilterCell = z.infer<typeof familyFilterCellSchema>;

/** Supplied Family Foundry patch bytes. Native schema and semantic validation remain FF's job. */
export const familiesPatchSourceSchema = podDraftSourceSchema.strict().refine((source) => {
  try {
    const value: unknown = JSON.parse(source.content);
    return (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      "patch" in value &&
      value.patch !== null &&
      typeof value.patch === "object" &&
      !Array.isArray(value.patch) &&
      "$schema" in value &&
      typeof value.$schema === "string" &&
      value.$schema.endsWith("/schemas/settings/FamilyFoundry/patches.json")
    );
  } catch {
    return false;
  }
}, "Supply JSON for the native Family Foundry patches schema");
export const familiesPatchCellSchema = draftCellSchema(familiesPatchSourceSchema).strict();
export type FamiliesPatchCell = z.infer<typeof familiesPatchCellSchema>;

/** Who held a family back. The route door checks it is the writer, so it is never just claimed. */
export const exclusionAuthorSchema = authorSchema;
export type FamilyExclusions = Record<string, { by: z.infer<typeof exclusionAuthorSchema> }>;

/**
 * The Families route document is authored Work and nothing else. The spec is the page's member
 * (one address, sent as `source`) or the members plan generates from edited cells;
 * plans and receipts are results. This document holds only the scope and staged edits,
 * and what a human or pea held back.
 */
const familiesDocumentSchema = z
  .object({
    writeIntent: writeIntentSchema.optional(),
    /**
     * The audited scope is a shared cell: either author stages it, and plan reads the
     * current edit. A bare filter is old Work, so it fails closed.
     */
    scope: familyFilterCellSchema.default({}),
    /**
     * Families held back from plan, keyed by family NAME, each with who held it back. An all-digit
     * key is an old element id, so it fails closed rather than reading as a name.
     */
    excluded: z
      .record(
        z.string().regex(/\D/, "an exclusion key is a family name, never an element id"),
        z.object({ by: exclusionAuthorSchema }).strict(),
      )
      .default({})
      .meta({ title: "excluded families" }),
    cells: z.record(familyCellKeySchema, familyCellStateSchema).default({}),
    /** One reviewed native FF patch source, beside per-type cell edits. Only one source may have edits. */
    patch: familiesPatchCellSchema.default({}),
    executionOptions: familyExecutionOptionsSchema.optional().meta({ title: "execution options" }),
    /** The pod either author plans the draft in and saves it to. */
    pod: z.string().min(1).optional().meta({ title: "Pod" }),
    /** The host-owned observation carries the epoch. Time is for display only. */
    captureId: z.string().optional().meta({ title: "capture id", internal: true }),
    takenAt: z.string().nullable().default(null).meta({ title: "capture time", internal: true }),
  })
  .strict();
export type FamiliesRouteDocument = z.infer<typeof familiesDocumentSchema>;

/** The current scope edit: the only one the matrix audits and plan resolves. */
export const stagedFilter = (doc: FamiliesRouteDocument): AppliedFilter | null =>
  doc.scope.edit?.value ?? null;

/**
 * The included plan hashes an apply must reproduce exactly, keyed by the id each name resolved to in
 * that sealed plan. Server and client share this.
 */
export const familiesIncluded = (
  plan: { entries: readonly FamilyPlanDecisionEntry[] },
  excluded: FamilyExclusions,
): Record<string, string> =>
  Object.fromEntries(
    plan.entries
      .filter(
        (entry) =>
          entry.familyId != null &&
          !Object.hasOwn(excluded, entry.familyName) &&
          entry.refusals.length === 0 &&
          (entry.changes.length > 0 || entry.runEffects.length > 0),
      )
      .map((entry) => [String(entry.familyId), entry.planHash]),
  );

/** The planned families held back, and by whom: what the plan sheet states line by line. */
export const familiesExcluded = (
  plan: { entries: readonly FamilyPlanDecisionEntry[] },
  excluded: FamilyExclusions,
) =>
  plan.entries.flatMap((entry) => {
    const held = Object.hasOwn(excluded, entry.familyName) ? excluded[entry.familyName] : undefined;
    return held ? [{ familyName: entry.familyName, by: held.by }] : [];
  });

export const familiesRouteState = {
  route: "families",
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
    'Shared Family Foundry Work. Set scope.edit to {value:{categoryNames,familyNames,placementScope}}. Set cells.<key>.edit for the SubjectRef key name:["<familyName>","<typeName>"]#field:<parameter> (reserved % : ~ @ # / escaped as %xx) from scopeTypes, or patch.edit for exact native patch source bytes. Either author may replace or clear staged edits (last writer wins) and exclusions at the expected Work revision. Apply plans/checks/writes/readbacks the submitted edits; native patch and per-type edits are mutually exclusive.',
  scopeKind: "document",
  schema: familiesDocumentSchema,
} satisfies RouteStateSpec<typeof familiesDocumentSchema>;

export const familiesObservationSchema = z.object({
  id: z.string(),
  work: workKeySchema,
  document: documentKeySchema,
  documentTitle: z.string().optional(),
  filter: appliedScopeSchema,
  capturedAt: z.string(),
  /** Only a complete fleet read can attest the whole matrix. */
  epoch: documentEpochSchema.optional(),
  completedAt: z.string(),
  envelope: z.object({ revision: z.number().int() }).optional(),
  progress: familiesReadProgressSchema.optional(),
  readback: z
    .object({
      sourceId: z.string(),
      verifiedFamilies: z.array(z.object({ name: z.string(), at: z.string() })),
    })
    .optional(),
  result: nativeResponseSchema("revit.matrix.loaded-families"),
});
export const familiesObservationSummarySchema = familiesObservationSchema
  .omit({ result: true })
  .extend({ familyCount: z.number(), typeCount: z.number(), issueCount: z.number() });
export type FamiliesObservation = z.output<typeof familiesObservationSchema>;
/** An observation without its matrix: what a receipt or a listing carries (the matrix stays in the capture). */
export const summarizeFamiliesObservation = ({
  result,
  ...reading
}: FamiliesObservation): FamiliesObservationSummary => ({
  ...reading,
  familyCount: result.families.length,
  typeCount: result.families.reduce((count, family) => count + family.typeNames.length, 0),
  issueCount: result.issues.length,
});
export type FamiliesObservationSummary = Omit<FamiliesObservation, "result"> & {
  familyCount: number;
  typeCount: number;
  issueCount: number;
};

export const FAMILIES_DEFAULT_QUERY = "!empty !absent";
