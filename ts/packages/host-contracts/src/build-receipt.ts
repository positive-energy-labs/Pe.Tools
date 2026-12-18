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

/** The host supplies expectedDocumentKey from the selected opening. Evidence stays on the host.
 * A build that cites a rehearsal names no design of its own: it builds the rehearsal's recipe, so
 * `level`, `intentJson`, `expectedTerminalIds` and `expectedGeneration` come only from a build
 * without one; a build citing a convert-current-draft rehearsal is pinned to the draft Revit
 * recorded on that run. No input names a draft content digest: only a rehearsal record supplies it. */
export const placementBuildInputSchema = z.strictObject({
  action,
  mode: mode.optional(),
  level: z.string().trim().min(1).nullish(),
  intentJson: z.string().nullish(),
  expectedTerminalIds: z.array(z.int()).nullish(),
  expectedGeneration: z.string().nullish(),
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
  generation: z.string().nullable(),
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
