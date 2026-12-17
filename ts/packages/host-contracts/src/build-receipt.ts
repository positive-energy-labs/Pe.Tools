import { z } from "zod";
import type { PlacementBuild } from "../generated/host-ops.generated.ts";
import { nativeResponseDefinitionSchema } from "./native-schemas.ts";
import { documentKeySchema } from "./document-key.ts";

type Outcome = PlacementBuild.Res.Response;
const definition = <K extends keyof Outcome>(name: string) =>
  nativeResponseDefinitionSchema<Outcome[K]>("placement.build", name);
const action = definition<"action">("PlacementBuildAction");
const mode = definition<"mode">("PlacementBuildMode");
const observationId = z.string().regex(/^[0-9a-f]{64}$/);
const alternative = z.strictObject({ id: z.uuid(), revision: z.int().nonnegative() });

/** The host supplies expectedDocumentKey from the selected opening. Evidence stays on the host. */
export const placementBuildInputSchema = z.strictObject({
  action,
  mode: mode.optional(),
  level: z.string().trim().min(1),
  intentJson: z.string().nullish(),
  expectedTerminalIds: z.array(z.int()).nullish(),
  expectedGeneration: z.string().nullish(),
  alternative: alternative.nullish(),
  rehearsalRunId: z.uuid().nullish(),
  observationId: observationId.nullish(),
});

export const buildReceiptSchema = z.strictObject({
  receiptId: z.uuid(),
  actionReceiptId: z.string().min(1).nullable(),
  document: documentKeySchema,
  observationId: observationId.nullable(),
  alternative: alternative.nullable(),
  rehearsalRunId: z.uuid().nullable(),
  mode,
  action,
  state: definition<"state">("PlacementBuildState"),
  generation: z.string().nullable(),
  kept: z.boolean(),
  replaceable: z.boolean(),
  draftRetained: z.boolean(),
  residueCount: z.int().nonnegative(),
  failureKind: definition<"failureKind">("PlacementFailureKind"),
  reason: z.string().nullable(),
  blocker: z.string().nullable(),
  targetRecheck: definition<"targetRecheck">("PlacementTargetRecheck"),
  jointsVerified: z.boolean(),
  clearanceVerified: z.boolean(),
  rehearsalComparison: z
    .strictObject({
      rehearsalRunId: z.uuid(),
      matchesClearance: z.boolean(),
      matchesJoints: z.boolean(),
      summary: z.string(),
      differences: z.array(z.string()),
    })
    .nullable(),
  placedElementIds: z.array(z.int()),
  placedUniqueIds: z.array(z.string().min(1)),
  seq: z.int().positive(),
  recordedMs: z.int().nonnegative(),
});
export type BuildReceipt = z.infer<typeof buildReceiptSchema>;
