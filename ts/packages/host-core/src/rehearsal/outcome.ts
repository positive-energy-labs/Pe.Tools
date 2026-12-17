/**
 * A native rehearsal's outcome as the host keeps it (ADR 0075, J9). Revit runs a recipe, reads the
 * changed region and named systems, rolls back and proves restoration; the host keeps what it
 * learned, bound to the design alternative revision whose recipe ran. Only a `confirmed` run with
 * certain restoration answers as "checked in Revit"; uncertain restoration is an `incident`.
 *
 * Portable: no Node module.
 */
import { canonicalRouteInput, documentKeySchema } from "@pe/host-contracts/agent";
import { z } from "zod";
import { workInputRefSchema, type WorkInputRef } from "../selection/schema.ts";
import { sha256Hex } from "../sha256.ts";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
export const REHEARSAL_RECIPE_SCHEMA = "pe.rehearsal-recipe/1";

export const rehearsalStateSchema = z.enum(["confirmed", "cancelled", "refused", "incident"]);
export type RehearsalState = z.infer<typeof rehearsalStateSchema>;
export const rehearsalMethodSchema = z.enum(["in-place", "detached-worker"]);
export type RehearsalMethod = z.infer<typeof rehearsalMethodSchema>;
const alternativeRefSchema = z.strictObject({ id: z.uuid(), revision: z.int().nonnegative() });
export type RehearsalAlternative = z.infer<typeof alternativeRefSchema>;

/** One element or document state the rollback did not restore. */
const residueSchema = z.looseObject({
  elementId: z.int(),
  uniqueId: z.string().nullish(),
  kind: z.string().min(1),
  detail: z.string(),
});
/** Revit's restoration proof: the opaque revisions around the rolled-back group and what survived. */
const restorationSchema = z.looseObject({
  revisionBefore: z.int().nonnegative(),
  revisionAfter: z.int().nonnegative(),
  /** Rolled-back groups advance `Revision` opaquely (J1 arm 3); the epoch is recorded, never trusted. */
  opaque: z.boolean(),
  rollbackSucceeded: z.boolean(),
  confirmed: z.boolean(),
  residue: z.array(residueSchema),
  reason: z.string().nullish(),
});
/** One engineering system read inside the rehearsal (C# `DuctSystem`), kept as Revit read it. */
const systemReadingSchema = z.looseObject({});

/** The native outcome on the wire (`lp/native-revit` `RehearsalOutcome`). */
export const rehearsalOutcomeWireSchema = z.looseObject({
  run: z.uuid(),
  recipeSha256: sha256Schema,
  /** A rehearsal the host stores is always of one alternative revision. */
  alternative: alternativeRefSchema,
  documentKey: documentKeySchema,
  method: rehearsalMethodSchema.nullish(),
  state: rehearsalStateSchema,
  reason: z.string().nullish(),
  restoration: restorationSchema,
  systems: z.array(systemReadingSchema).default([]),
  /** The private Space staging receipt of the changed region (`SpaceStagingReceipt`), or none. */
  region: z.unknown().nullish(),
  createdUniqueIds: z.array(z.string().min(1)).default([]),
});
export type RehearsalOutcomeWire = z.output<typeof rehearsalOutcomeWireSchema>;

/** One run as the host keeps it: the native outcome bound to its document, inputs and region. */
export const rehearsalRunSchema = z.strictObject({
  run: z.uuid(),
  document: documentKeySchema,
  alternative: alternativeRefSchema,
  recipeSha256: sha256Schema,
  /** The materialized Work the recipe was built from, by exact content. */
  inputs: z.array(workInputRefSchema),
  /** Null when the gate refused before choosing a method. */
  method: rehearsalMethodSchema.nullable(),
  /** What the host stands behind: `confirmed` only with certain restoration. */
  state: rehearsalStateSchema,
  /** What Revit reported, kept even when the host demoted it to an incident. */
  claimed: rehearsalStateSchema,
  reason: z.string().nullable(),
  restoration: restorationSchema,
  systems: z.array(systemReadingSchema),
  createdUniqueIds: z.array(z.string().min(1)),
  /** The region capture (`origin: rehearsal`), published before this row names it. */
  observationId: sha256Schema.nullable(),
  /** Strictly increasing in record order across the store: "newest" never reads a clock. */
  seq: z.int().positive(),
  recordedMs: z.int().nonnegative(),
});
export type RehearsalRun = z.infer<typeof rehearsalRunSchema>;

/**
 * What the host stands behind. A confirmed claim whose restoration Revit did not confirm, whose
 * rollback failed or that left residue is an incident: uncertain restoration never earns "checked
 * in Revit".
 */
export const standingOf = (
  outcome: RehearsalOutcomeWire,
): { readonly state: RehearsalState; readonly reason: string | null } => {
  const reason = outcome.reason ?? null;
  if (outcome.state !== "confirmed") return { state: outcome.state, reason };
  const { restoration } = outcome;
  if (!restoration.rollbackSucceeded || !restoration.confirmed || restoration.residue.length > 0)
    return {
      state: "incident",
      reason: `Revit claimed confirmed with uncertain restoration: ${
        restoration.reason ??
        (restoration.residue.map((r) => `${r.kind} ${r.elementId}`).join(", ") ||
          "rollback not confirmed")
      }.`,
    };
  return { state: "confirmed", reason };
};

/** The Work content one alternative revision holds, as its rehearsal recipe names it. */
export interface RecipeSource {
  readonly document: string;
  readonly revision: number;
  readonly work: ReadonlyArray<{
    readonly key: WorkInputRef["key"];
    readonly sha256: string;
    readonly sizeBytes: number;
  }>;
}

/**
 * The recipe of one alternative revision: its specified edits, by exact Work content. Its SHA-256 is
 * the identity a run must echo; editing the recipe makes a new revision with another digest, so an
 * old run can never stand as the new revision's rehearsal. `inputs` names the same content with the
 * alternative revision as its Work revision (alternative Work has no live revision of its own).
 */
export const rehearsalRecipeOf = (source: RecipeSource) => {
  const work = source.work
    .map((w) => ({ key: w.key, sha256: w.sha256, sizeBytes: w.sizeBytes }))
    .toSorted((a, b) => {
      const x = canonicalRouteInput(a.key);
      const y = canonicalRouteInput(b.key);
      return x < y ? -1 : x > y ? 1 : 0;
    });
  const recipe = { schema: REHEARSAL_RECIPE_SCHEMA, document: source.document, work };
  const inputs: WorkInputRef[] = work.map((w) => ({ ...w, revision: source.revision }));
  return { recipe, recipeSha256: sha256Hex(canonicalRouteInput(recipe)), inputs };
};
