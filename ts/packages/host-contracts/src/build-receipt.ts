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

export const placementIntentJsonSchema = z
  .string()
  .refine(
    (s) => s.trim() !== "",
    "intentJson is blank: omit it for no solve, or pass intent JSON.",
  );

const GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const canonicalGeneration = (value: string): string | null => {
  const g = value.trim().toLowerCase();
  return GENERATION.test(g) ? g : null;
};

export const sameGeneration = (a: string | null | undefined, b: string | null | undefined) => {
  const left = a == null ? null : canonicalGeneration(a);
  return left !== null && b != null && left === canonicalGeneration(b);
};

const draftGenerationPinSchema = z
  .string()
  .trim()
  .min(1, "expectedGeneration is blank: omit it for no pin, or pass the draft generation.")
  .toLowerCase()
  .regex(GENERATION, "expectedGeneration is not a draft generation GUID.");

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

const outcomeReceipt = z.strictObject({
  ...provenance,
  mode,
  action,
  state: definition<"state">("PlacementBuildState"),
  generation: z.string().nullable(),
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

const incidentReceipt = z.strictObject({
  ...provenance,
  state: z.literal("incident"),
  reasons: z.array(z.string().min(1)).min(1),
  native: nativeResponseSchema("placement.build"),
});

export const buildReceiptSchema = z.union([outcomeReceipt, incidentReceipt]);
export type BuildReceipt = z.infer<typeof buildReceiptSchema>;
