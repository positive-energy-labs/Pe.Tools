import { workKeySchema, type DocumentBasisRef, type DocumentKey } from "@pe/host-contracts/agent";
import type { OpResponseOf } from "@pe/host-contracts/operation-types";
import { z } from "zod";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const workInputRefSchema = z.strictObject({
  key: workKeySchema,
  revision: z.int().nonnegative(),
  sha256: sha256Schema,
  sizeBytes: z.int().nonnegative(),
});
export type WorkInputRef = z.infer<typeof workInputRefSchema>;

export const consumedInputsSchema = z.strictObject({ work: z.array(workInputRefSchema) });
export type ConsumedInputs = z.infer<typeof consumedInputsSchema>;
export const NO_INPUTS: ConsumedInputs = { work: [] };

export const selectionOriginSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("observed") }),
  z.strictObject({
    kind: z.literal("rehearsal"),
    run: z.string().min(1),
    recipeSha256: sha256Schema,
    inputs: z.array(workInputRefSchema),
  }),
]);
export type SelectionOrigin = z.infer<typeof selectionOriginSchema>;
export const OBSERVED: SelectionOrigin = { kind: "observed" };

export type SelectionTarget =
  | { readonly kind: "live"; readonly basis: DocumentBasisRef | null }
  | { readonly kind: "point"; readonly id: string }
  | {
      readonly kind: "alternative";
      readonly id: string;
      readonly revision: number;
      readonly rehearsal?: string | undefined;
    };

export type SelectionIntent = "saved" | "analysis" | "live";

export interface DesignSelection {
  readonly document: DocumentKey;
  readonly target: SelectionTarget;
  readonly intent: SelectionIntent;
  readonly origin: SelectionOrigin;
}

export interface SavedSelection extends DesignSelection {
  readonly target: Extract<SelectionTarget, { readonly kind: "point" }>;
  readonly intent: "saved";
}

export type SelectionLabel = OpResponseOf<"space.query">["selection"];
export const observedLabel = (intent: SelectionIntent, point: string | null): SelectionLabel => ({
  origin: "observed",
  alternative: null,
  intent,
  point,
  laterEvidence: [],
});
