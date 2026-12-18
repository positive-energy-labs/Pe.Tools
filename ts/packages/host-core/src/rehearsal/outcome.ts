/**
 * A native rehearsal's outcome as the host keeps it (ADR 0075, J9). Revit runs a recipe, reads the
 * changed region and named systems, rolls back and proves restoration; the host keeps what it
 * learned, bound to the design alternative revision it rehearsed. Only a `confirmed` run with
 * certain restoration answers as "checked in Revit"; uncertain restoration is an `incident`.
 *
 * Recipe identity is Revit's: `recipeSha256` is the digest native computed from the recipe it
 * actually ran, never one a caller asserted. The host cannot recompute it, so it binds it instead:
 * an alternative revision's first run that opened in Revit pins the revision's recipe, and a later
 * run of another recipe on that revision never answers for it (edit the alternative: a new
 * revision, a new recipe).
 *
 * Portable: no Node module.
 */
import {
  documentKeySchema,
  openFenceSchema,
  trialIdentitySchema,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import type { RehearsalNativeRun } from "@pe/host-contracts/generated";
import type { OpResponseOf } from "@pe/host-contracts/operation-types";
import { z } from "zod";
import { workInputRefSchema } from "../selection/schema.ts";

export const rehearsalSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const sha256Schema = rehearsalSha256Schema;

/**
 * Immutable saved-file identity of the on-disk model a detached worker opened (ADR 0075, J9).
 * Bound to path, Revit year, byte size, mtime (ms), and SHA-256 of file bytes — never path alone —
 * so resaving or replacing a model at the same path recycles the warm worker and detached outcomes
 * carry durable provenance of which saved file they ran on.
 */
export const savedFileIdentitySchema = z.strictObject({
  path: z.string().min(1),
  year: z.int().positive(),
  sizeBytes: z.int().nonnegative(),
  mtimeMs: z.number().finite().nonnegative(),
  sha256: sha256Schema,
});
export type SavedFileIdentity = z.infer<typeof savedFileIdentitySchema>;

export const sameSavedFile = (a: SavedFileIdentity, b: SavedFileIdentity): boolean =>
  a.path === b.path &&
  a.year === b.year &&
  a.sizeBytes === b.sizeBytes &&
  a.mtimeMs === b.mtimeMs &&
  a.sha256 === b.sha256;

const rehearsalBindingFieldSchema = z.enum([
  "run",
  "alternative",
  "revision",
  "document",
  "opening",
  "recipe",
]);
export type RehearsalBindingField = z.infer<typeof rehearsalBindingFieldSchema>;

const rehearsalBindingMismatchSchema = z.strictObject({
  field: rehearsalBindingFieldSchema,
  expected: z.unknown(),
  actual: z.unknown(),
});
export type RehearsalBindingMismatch = z.infer<typeof rehearsalBindingMismatchSchema>;

/**
 * The native outcome exactly as the generated catalog types it (C# `RehearsalOutcome`): the
 * native-to-host wire. Ingest spells it (`spelledOutcome`) before anything is stored; nothing
 * keeps or serves this form.
 */
export type RehearsalOutcome = RehearsalNativeRun.Res.Response;
/** The host's public answer: the outcome in trial spelling, what the run row keeps and serves. */
export type RehearsalAnswer = OpResponseOf<"rehearsal.run">;
/** Decoded through the catalog's own response schema: no hand-written copy of the wire. */
export const decodeRehearsalOutcome = (raw: unknown) =>
  nativeResponseSchema("rehearsal.native-run").safeParse(raw);

const rehearsalStateSchema = z.enum([
  "confirmed",
  "cancelled",
  "refused",
  "incident",
]) satisfies z.ZodType<RehearsalOutcome["state"]>;
export type RehearsalState = RehearsalOutcome["state"];
export type RehearsalMethod = NonNullable<RehearsalOutcome["method"]>;
const alternativeRefSchema = z.strictObject({ id: z.uuid(), revision: z.int().nonnegative() });
export type RehearsalAlternative = z.infer<typeof alternativeRefSchema>;
/** Kept as Revit wrote it; decoded by the catalog schema before the host ever stored it. */
const asWritten = <T>() => z.custom<T>((value) => value !== null && typeof value === "object");

/**
 * The elements a run created, by the bare ids Revit gave them: the run's one private column,
 * stored beside its row (`RehearsalOutcomes.trialElements`), never in it. Only the re-spelling of
 * a rehearsed Space answer reads it (`trial.ts`); no route serves it.
 */
export const trialElementsSchema = z.strictObject({
  uniqueIds: z.array(z.string().min(1)),
  elementIds: z.array(z.int()),
});
export type TrialElements = z.infer<typeof trialElementsSchema>;

/**
 * One run as the host keeps it: the outcome as ingest spelled it (every created element in its
 * trial spelling), bound to its document, inputs, saved-file basis (when detached) and region,
 * with the host's standing.
 */
export const rehearsalRunBaseSchema = z.strictObject({
  run: z.uuid(),
  document: documentKeySchema,
  alternative: alternativeRefSchema,
  /** Native's digest of the recipe it ran; one per alternative revision (the first run pins it). */
  recipeSha256: sha256Schema,
  /** The alternative revision's materialized Work, by exact content, as it stood when admitted. */
  inputs: z.array(workInputRefSchema),
  /** Null when the gate refused before choosing a method. */
  method: z
    .enum(["in-place", "detached-worker"])
    .nullable() satisfies z.ZodType<RehearsalMethod | null>,
  /**
   * Immutable saved-file identity for detached worker runs (required when `method` is
   * `"detached-worker"`); null for in-place session runs.
   */
  savedFile: savedFileIdentitySchema.nullable(),
  /** What the host stands behind: `confirmed` only with certain restoration. */
  state: rehearsalStateSchema,
  /** What Revit reported, kept even when the host demoted it to an incident. */
  claimed: rehearsalStateSchema,
  /** The host's reason, built from spelled text only. */
  reason: z.string().nullable(),
  // The answer as ingest spelled it (`spelledOutcome`); `keptAnswer` serves exactly this.
  documentKey: z.string(),
  openingFence: asWritten<RehearsalAnswer["openingFence"]>(),
  route: asWritten<RehearsalAnswer["route"]>(),
  restoration: asWritten<RehearsalAnswer["restoration"]>(),
  systems: z.array(asWritten<RehearsalAnswer["systems"][number]>()),
  createdUniqueIds: z.array(trialIdentitySchema),
  createdElementIds: z.array(trialIdentitySchema),
  epoch: asWritten<NonNullable<RehearsalAnswer["epoch"]>>().nullish(),
  ductHeal: asWritten<NonNullable<RehearsalAnswer["ductHeal"]>>().nullish(),
  ductAssignFan: asWritten<NonNullable<RehearsalAnswer["ductAssignFan"]>>().nullish(),
  placementReport: z.string().nullish(),
  /** The draft a convert-current-draft recipe converted (generation and content digest, read by
   * Revit before the run): a build citing this run is pinned to exactly it. */
  placementDraft: z.strictObject({ generation: z.uuid(), digest: z.string().min(1) }).nullish(),
  /** The region capture (`origin: rehearsal`), published before this row names it. */
  observationId: sha256Schema.nullable(),
  /** Strictly increasing in record order across the store: "newest" never reads a clock. */
  seq: z.int().positive(),
  recordedMs: z.int().nonnegative(),
});

export const checkSavedFileInvariant = (
  row: { readonly method: RehearsalMethod | null; readonly savedFile: SavedFileIdentity | null },
  ctx: z.RefinementCtx,
) => {
  if (row.method === "detached-worker" && row.savedFile === null) {
    ctx.addIssue({
      code: "custom",
      path: ["savedFile"],
      message: "Detached worker rehearsals must record an immutable savedFile identity.",
    });
  }
  if (row.method === "in-place" && row.savedFile !== null) {
    ctx.addIssue({
      code: "custom",
      path: ["savedFile"],
      message: "In-place session rehearsals must not carry a detached savedFile identity.",
    });
  }
};

const rehearsalRunSchema = rehearsalRunBaseSchema.superRefine(checkSavedFileInvariant);
export type RehearsalRun = z.infer<typeof rehearsalRunSchema>;

/**
 * Inspectable quarantine record persisted when a rehearsal reply contradicts its admitted binding
 * (wrong run, alternative, revision, document, opening fence, or recipe). Recorded in
 * `rehearsal_incident` without pinning or mutating any `rehearsal_run` / `rehearsal_pin` row; all
 * reported free text is already trial-spelled so zero bare created ids are kept.
 */
export const rehearsalBindingIncidentSchema = z.strictObject({
  run: z.uuid(),
  document: documentKeySchema,
  alternative: alternativeRefSchema,
  ranIn: z.enum(["session", "worker"]),
  openingFence: openFenceSchema.nullable() satisfies z.ZodType<OpenFence | null>,
  savedFile: savedFileIdentitySchema.nullable(),
  expectedRecipeSha256: sha256Schema.nullable(),
  inputs: z.array(workInputRefSchema),
  reported: z.strictObject({
    run: z.string(),
    alternative: alternativeRefSchema.nullable(),
    documentKey: z.string(),
    openingFence: asWritten<RehearsalAnswer["openingFence"]>(),
    recipeSha256: z.string(),
    state: rehearsalStateSchema,
    method: z.enum(["in-place", "detached-worker"]).nullable(),
    restorationConfirmed: z.boolean(),
    reason: z.string().nullable(),
  }),
  mismatches: z.array(rehearsalBindingMismatchSchema).min(1),
  reason: z.string().min(1),
  recordedMs: z.int().nonnegative(),
});
export type RehearsalBindingIncident = z.infer<typeof rehearsalBindingIncidentSchema>;

/**
 * The public answer a kept run serves: its spelled outcome and the host's standing, each member
 * named (never a spread of the row, so a host column can never ride along), no region receipt.
 */
export const keptAnswer = (row: RehearsalRun): RehearsalAnswer => {
  const { epoch, ductHeal, ductAssignFan, placementReport, placementDraft } = row;
  const answer = {
    run: row.run,
    recipeSha256: row.recipeSha256,
    alternative: row.alternative,
    documentKey: row.documentKey,
    openingFence: row.openingFence,
    method: row.method,
    state: row.state,
    route: row.route,
    restoration: row.restoration,
    systems: row.systems,
    region: null,
    createdUniqueIds: row.createdUniqueIds,
    createdElementIds: row.createdElementIds,
    reason: row.reason,
    // An answer omits what Revit omitted: `/pe/do` checks it as JSON, which has no `undefined`.
    ...(epoch === undefined ? {} : { epoch }),
    ...(ductHeal === undefined ? {} : { ductHeal }),
    ...(ductAssignFan === undefined ? {} : { ductAssignFan }),
    ...(placementReport === undefined ? {} : { placementReport }),
    ...(placementDraft === undefined ? {} : { placementDraft }),
  } satisfies RehearsalAnswer;
  // Every answer member is named: a member the catalog adds fails here until it is kept.
  const named: [Exclude<keyof RehearsalAnswer, keyof typeof answer>] extends [never]
    ? true
    : never = true;
  return named && answer;
};

/**
 * The restoration check that measures modified existing elements (identity, version and geometry;
 * not untracked parameter values). Without it, nothing about modified elements is proven.
 */
const ELEMENT_GEOMETRY = "modified-element-geometry";

/**
 * What the host stands behind, whatever Revit claimed:
 * - Restoration Revit could not prove is an incident in any state: a rollback that failed (or, for a
 *   group that opened, is not known to have succeeded) or residue left in the document.
 * - A confirmed claim stands only on real restoration evidence: a method that ran, a route that was
 *   not refused, a group that opened, a rollback that succeeded, Revit's own confirmation, no
 *   residue and the modified element geometry measured. Anything less is an incident: uncertain
 *   restoration never earns "checked in Revit".
 */
export const standingOf = (
  outcome: Pick<RehearsalAnswer, "state" | "reason" | "method" | "route" | "restoration">,
): { readonly state: RehearsalState; readonly reason: string | null } => {
  const reason = outcome.reason ?? null;
  const r = outcome.restoration;
  const unrestored = [
    r.rollbackSucceeded === false
      ? "rollback failed"
      : r.opened && r.rollbackSucceeded !== true && "rollback not proven",
    // Read from the spelled outcome: a created element is named only in its trial spelling.
    ...r.residue.map((x) => (x.uniqueId ? `${x.kind} ${x.uniqueId}` : x.kind)),
  ].filter((d): d is string => d !== false);
  if (outcome.state !== "confirmed") {
    if (outcome.state === "incident" || unrestored.length === 0)
      return { state: outcome.state, reason };
    return {
      state: "incident",
      reason: `Revit reported ${outcome.state} with uncertain restoration: ${r.reason ?? unrestored.join(", ")}.`,
    };
  }
  const doubt = [
    outcome.method == null && "no method ran",
    outcome.route.kind === "refused" && `route refused (${outcome.route.reason})`,
    !r.opened && "no rehearsal group opened",
    !r.confirmed && "restoration not confirmed",
    !r.checksPerformed.includes(ELEMENT_GEOMETRY) && `no ${ELEMENT_GEOMETRY} check`,
  ]
    .filter((d): d is string => d !== false)
    .concat(unrestored);
  if (doubt.length === 0) return { state: "confirmed", reason };
  return {
    state: "incident",
    reason: `Revit claimed confirmed with uncertain restoration: ${r.reason ?? doubt.join(", ")}.`,
  };
};
