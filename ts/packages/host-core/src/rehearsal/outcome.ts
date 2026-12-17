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
import { documentKeySchema } from "@pe/host-contracts/agent";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import type { RehearsalNativeRun } from "@pe/host-contracts/generated";
import { z } from "zod";
import { workInputRefSchema } from "../selection/schema.ts";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * The native outcome exactly as the generated catalog types it (C# `RehearsalOutcome`): the
 * native-to-host wire. Callers get the host's `RehearsalAnswer` (`trial.ts`), never this.
 */
export type RehearsalOutcome = RehearsalNativeRun.Res.Response;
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

/** One run as the host keeps it: the native outcome bound to its document, inputs and region. */
export const rehearsalRunSchema = z.strictObject({
  run: z.uuid(),
  document: documentKeySchema,
  alternative: alternativeRefSchema,
  /** Native's digest of the recipe it ran; one per alternative revision (the first run pins it). */
  recipeSha256: sha256Schema,
  /** The alternative revision's Work, by exact content, as it stood when the run was kept. */
  inputs: z.array(workInputRefSchema),
  /** Null when the gate refused before choosing a method. */
  method: z
    .enum(["in-place", "detached-worker"])
    .nullable() satisfies z.ZodType<RehearsalMethod | null>,
  /** What the host stands behind: `confirmed` only with certain restoration. */
  state: rehearsalStateSchema,
  /** What Revit reported, kept even when the host demoted it to an incident. */
  claimed: rehearsalStateSchema,
  reason: z.string().nullable(),
  restoration: asWritten<RehearsalOutcome["restoration"]>(),
  systems: z.array(asWritten<RehearsalOutcome["systems"][number]>()),
  createdUniqueIds: z.array(z.string().min(1)),
  /** The same created elements' ElementIds, as Revit observed them (never read off a UniqueId). */
  createdElementIds: z.array(z.int()),
  /** The region capture (`origin: rehearsal`), published before this row names it. */
  observationId: sha256Schema.nullable(),
  /** Strictly increasing in record order across the store: "newest" never reads a clock. */
  seq: z.int().positive(),
  recordedMs: z.int().nonnegative(),
});
export type RehearsalRun = z.infer<typeof rehearsalRunSchema>;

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
  outcome: RehearsalOutcome,
): { readonly state: RehearsalState; readonly reason: string | null } => {
  const reason = outcome.reason ?? null;
  const r = outcome.restoration;
  const unrestored = [
    r.rollbackSucceeded === false
      ? "rollback failed"
      : r.opened && r.rollbackSucceeded !== true && "rollback not proven",
    // Text names an element by UniqueId (re-spelled when the run created it), never a bare ElementId.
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
