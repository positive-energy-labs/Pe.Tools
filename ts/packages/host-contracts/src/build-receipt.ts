import { z } from "zod";
import type { PlacementBuild } from "../generated/host-ops.generated.ts";
import {
  nativeRequestSchema,
  nativeResponseDefinitionSchema,
  nativeResponseSchema,
} from "./native-schemas.ts";
import { documentKeySchema } from "./document-key.ts";

type Outcome = PlacementBuild.Res.Response;
const definition = <K extends keyof Outcome>(name: string) =>
  nativeResponseDefinitionSchema<Outcome[K]>("placement.build", name);
const action = definition<"action">("PlacementBuildAction");
const mode = definition<"mode">("PlacementBuildMode");
const observationId = z.string().regex(/^[0-9a-f]{64}$/);
const alternative = z.strictObject({ id: z.uuid(), revision: z.int().nonnegative() });

/**
 * The one absence rule for a placement intent, shared by a build, a rehearsal recipe and the recipe
 * the host keeps (C# `PlacementBuildRules.ValidateIntentPresence`): absent is null or omitted; a
 * present intent is non-blank. A blank string would read as "no solve" in Revit and as an intent
 * here, skipping the draft pins of a build that cites a convert-current-draft rehearsal.
 */
export const placementIntentJsonSchema = z
  .string()
  .refine(
    (s) => s.trim() !== "",
    "intentJson is blank: omit it for no solve, or pass intent JSON.",
  );

/** A draft generation as Revit spells it (C# `Guid.ToString("D")`): lowercase, hyphenated hex. */
const GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The one spelling of a draft generation (C# `PlacementDraftRules.CanonicalGeneration`): trimmed,
 * lowercased to Revit's "D" form; null when it is no GUID. */
const canonicalGeneration = (value: string): string | null => {
  const g = value.trim().toLowerCase();
  return GENERATION.test(g) ? g : null;
};

/**
 * Two generations are one draft exactly when both are GUIDs of one canonical spelling, as C#
 * `PlacementDraftRules.Pin` compares them: an absent or non-GUID generation names no draft.
 */
export const sameGeneration = (a: string | null | undefined, b: string | null | undefined) => {
  const left = a == null ? null : canonicalGeneration(a);
  return left !== null && b != null && left === canonicalGeneration(b);
};

/**
 * The one absence rule for a draft pin (C# `PlacementBuildRules.ValidateGenerationPin`): absent is
 * null or omitted; a present pin is a GUID, admitted in Revit's canonical spelling. A blank pin
 * would read as unpinned in Revit while the host held it as a pin; an uppercase or padded one would
 * pin Revit's draft yet never match the canonical generation Revit reports (preland-astra-01 #3).
 */
const draftGenerationPinSchema = z
  .string()
  .trim()
  .min(1, "expectedGeneration is blank: omit it for no pin, or pass the draft generation.")
  .toLowerCase()
  .regex(GENERATION, "expectedGeneration is not a draft generation GUID.");

/** The host supplies expectedDocumentKey from the selected opening. Evidence stays on the host.
 * A build that cites a rehearsal names no design of its own: it builds the rehearsal's recipe, so
 * `level`, `intentJson`, `expectedTerminalIds` and `expectedGeneration` come only from a build
 * without one; a build citing a convert-current-draft rehearsal is pinned to the draft Revit
 * recorded on that run. No input names a draft content digest: only a rehearsal record supplies it. */
export const placementBuildInputSchema = z.strictObject({
  action,
  mode: mode.optional(),
  level: z.string().trim().min(1).nullish(),
  intentJson: placementIntentJsonSchema.nullish(),
  expectedTerminalIds: z.array(z.int()).nullish(),
  expectedGeneration: draftGenerationPinSchema.nullish(),
  alternative: alternative.nullish(),
  rehearsalRunId: z.uuid().nullish(),
  observationId: observationId.nullish(),
});

/** What the host admitted and bound: the exact native request it sent and the evidence cited. */
const provenance = {
  receiptId: z.uuid(),
  actionReceiptId: z.string().min(1).nullable(),
  document: documentKeySchema,
  observationId: observationId.nullable(),
  alternative: alternative.nullable(),
  rehearsalRunId: z.uuid().nullable(),
  request: nativeRequestSchema("placement.build"),
  seq: z.int().positive(),
  recordedMs: z.int().nonnegative(),
};

/** A reply the host could stand behind: consistent with the admitted request and Settled Decision
 * #1, zero residue, every placed element named by both of its ids. */
const outcomeReceipt = z.strictObject({
  ...provenance,
  mode,
  action,
  state: definition<"state">("PlacementBuildState"),
  /** The draft the action left; a Solve or an automatic conversion with an intent makes a new one. */
  generation: z.string().nullable(),
  /** The draft Revit's pre-mutation checks read and pinned: what a replacing action replaced. */
  checkedGeneration: z.string().nullable(),
  kept: z.boolean(),
  replaceable: z.boolean(),
  draftRetained: z.boolean(),
  residueCount: z.literal(0),
  failureKind: definition<"failureKind">("PlacementFailureKind"),
  reason: z.string().nullable(),
  blocker: z.string().nullable(),
  targetRecheck: definition<"targetRecheck">("PlacementTargetRecheck"),
  jointsVerified: z.boolean(),
  clearanceVerified: z.boolean(),
  placed: z.array(z.strictObject({ elementId: z.int(), uniqueId: z.string().min(1) })),
});

/** A reply the host cannot stand behind as success or as clean rollback. Revit's outcome is kept
 * verbatim with the host's reasons; it is never evidence of either. */
const incidentReceipt = z.strictObject({
  ...provenance,
  state: z.literal("incident"),
  reasons: z.array(z.string().min(1)).min(1),
  native: nativeResponseSchema("placement.build"),
});

export const buildReceiptSchema = z.union([outcomeReceipt, incidentReceipt]);
export type BuildReceipt = z.infer<typeof buildReceiptSchema>;
