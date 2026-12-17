/**
 * Design selection (ADR 0075, model-knowledge J2): what one request side reads. Every door resolves
 * a side through the host's one selection resolver; nothing picks its own inputs.
 *
 * A side names its document, where it reads (`target`), why (`intent`) and whose evidence counts
 * (`origin`). A saved answer matches only inside its own selection, and the inputs it consumed
 * are frozen beside it, apart from the Work a point captured. The wire shows only the label, through
 * the `space.query` operation schema; everything here is the host's own persisted shape.
 */
import {
  documentBasisSchema,
  workKeySchema,
  type DocumentBasisRef,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { z } from "zod";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** One Work input by exact revision and content: SHA-256 of the bare document's JSON bytes. */
export const workInputRefSchema = z.strictObject({
  key: workKeySchema,
  revision: z.int().nonnegative(),
  sha256: sha256Schema,
  sizeBytes: z.int().nonnegative(),
});
export type WorkInputRef = z.infer<typeof workInputRefSchema>;

/**
 * One Space observation as evidence. Its ID is the digest of its manifest, so it binds every source
 * placement, read basis, transform to host and searched extent; compatibility checks read them there.
 */
export const observationInputRefSchema = z.strictObject({
  observationId: sha256Schema,
  host: documentBasisSchema,
  observedAt: z.string(),
});
export type ObservationInputRef = z.infer<typeof observationInputRefSchema>;

/** The inputs one answer actually consumed, frozen on its drift-checked result. */
export const consumedInputsSchema = z.strictObject({
  work: z.array(workInputRefSchema),
  observations: z.array(observationInputRefSchema),
});
export type ConsumedInputs = z.infer<typeof consumedInputsSchema>;
export const NO_INPUTS: ConsumedInputs = { work: [], observations: [] };

/** Observed reality, or a rehearsal bound to its run, recipe and the Work it materialized. */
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
  | { readonly kind: "alternative"; readonly id: string; readonly revision: number };

/**
 * `saved`: the point's own answers and evidence, unchanged. `analysis`: a new question over retained
 * evidence, labelled apart, which may use later compatible evidence. `live`: today's state.
 */
export type SelectionIntent = "saved" | "analysis" | "live";

export interface DesignSelection {
  readonly document: DocumentKey;
  readonly target: SelectionTarget;
  readonly intent: SelectionIntent;
  readonly origin: SelectionOrigin;
}

/** How a resolved side used evidence: always its own, plus any later evidence analysis admitted. */
export interface SelectionLabel {
  readonly intent: SelectionIntent;
  readonly point: string | null;
  readonly laterEvidence: ReadonlyArray<string>;
}
