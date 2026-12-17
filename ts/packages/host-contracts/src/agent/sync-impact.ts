/**
 * `document.sync.impact` (MAP J10): what two syncs changed, and which design alternatives of one
 * document that change reaches, and why. The diff joins the two retained captures by element
 * `uniqueId` only (two locals of one central have different document keys and element ids may be
 * renumbered); each alternative's proposals and kept crossing pins are checked against the synced
 * elements, and swept again offline through Pe.Space over the capture taken at the later sync's own
 * basis. A missed capture or a missing post-sync picture is named, never reported as clear.
 */
import { z } from "zod";
import { documentBasisSchema, documentKeySchema } from "./document-key.ts";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const syncImpactRequestSchema = z.strictObject({
  /** Sync occurrence IDs (the Timeline's sync rows); they may come from two locals of one central. */
  before: z.uuid(),
  after: z.uuid(),
  /** The document whose alternatives are checked (each at its latest revision). */
  document: documentKeySchema,
  /** The post-sync Space capture to sweep; by default the captures at the later sync's own basis. */
  observationId: sha256Schema.optional(),
});
export type SyncImpactRequest = z.infer<typeof syncImpactRequestSchema>;

const syncElementSchema = z.strictObject({ uniqueId: z.string(), elementId: z.int() });
export const syncChangeKindSchema = z.enum(["arrived", "departed", "moved", "changed"]);
const syncGapSchema = z.strictObject({
  occurrenceId: z.string(),
  at: z.string().nullable(),
  reason: z.string(),
});

/** A clearance sweep of one kept pin's path, or one proposed run, over the post-sync capture. */
const sweepCheckSchema = z.strictObject({
  kind: z.enum(["pin", "edit"]),
  /** The pin id or the proposal edit id. */
  id: z.string(),
  status: z.enum(["answered", "gap"]),
  verdict: z.enum(["full-clear", "full-blocked", "sampled-gap", "unknown"]).nullable(),
  minClearanceFt: z.number().nullable(),
  /** Every blocking subject's unique id, nearest first. */
  obstructions: z.array(z.string()),
  gap: z.string().nullable(),
});

/** One reason an alternative is affected, naming the synced element and what it reaches. */
const findingSchema = z.strictObject({
  uniqueId: z.string(),
  elementId: z.int(),
  change: syncChangeKindSchema,
  /**
   * - `edit-subject`: a proposal edits the synced element itself;
   * - `pin-subject` / `pin-obstruction`: a kept pin's subject, or its recorded obstruction, is it;
   * - `now-blocks`: the post-sync sweep is blocked by it;
   * - `now-clears`: it blocked the pin when pinned and the post-sync sweep no longer names it.
   */
  effect: z.enum(["edit-subject", "pin-subject", "pin-obstruction", "now-blocks", "now-clears"]),
  edit: z.string().nullable(),
  pin: z.uuid().nullable(),
  verdict: sweepCheckSchema.shape.verdict,
  minClearanceFt: z.number().nullable(),
  reason: z.string(),
});

const alternativeRefSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  revision: z.int().nonnegative(),
  basePointId: z.string(),
});
const alternativeImpactSchema = z.strictObject({
  alternative: alternativeRefSchema,
  findings: z.array(findingSchema).min(1),
  checks: z.array(sweepCheckSchema),
});

export const syncImpactResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("gap"), gaps: z.array(syncGapSchema) }),
  z.strictObject({
    status: z.literal("compared"),
    afterBasis: documentBasisSchema,
    arrived: z.array(syncElementSchema),
    departed: z.array(syncElementSchema),
    moved: z.array(syncElementSchema),
    changed: z.array(syncElementSchema),
    unchanged: z.int().nonnegative(),
    /** The post-sync captures every sweep used; null when none could be selected. */
    observation: z
      .strictObject({ observationIds: z.array(z.string()), observedAt: z.string() })
      .nullable(),
    /** Why nothing was swept again: no capture at the later sync's basis, or its gap. */
    observationGap: z.string().nullable(),
    affectedAlternatives: z.array(alternativeImpactSchema),
    /** The rest: `unaffected` only when every sweep answered; otherwise `unknown`, with why. */
    otherAlternatives: z.array(
      z.strictObject({
        alternative: alternativeRefSchema,
        status: z.enum(["unaffected", "unknown"]),
        reason: z.string().nullable(),
        checks: z.array(sweepCheckSchema),
      }),
    ),
  }),
]);
export type SyncImpactResult = z.infer<typeof syncImpactResultSchema>;
export type SyncImpactFinding = z.infer<typeof findingSchema>;
export type SyncSweepCheck = z.infer<typeof sweepCheckSchema>;
