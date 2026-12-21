import { documentKeySchema, placementIntentJsonSchema } from "@pe/host-contracts/agent";
import type { RehearsalNativeRun } from "@pe/host-contracts/generated";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { Struct } from "effect";
import { z } from "zod";
import { workInputRefSchema } from "../selection/schema.ts";

export const rehearsalSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
export const rehearsedPlacementSchema = z.strictObject({
  level: z.string().refine((level) => level.trim().length > 0),
  intentJson: placementIntentJsonSchema.nullable(),
  convertDraft: z.boolean(),
}) satisfies z.ZodType<Required<RehearsalNativeRun.Req.PlacementRehearsalRecipe>>;
export type RehearsedPlacement = z.infer<typeof rehearsedPlacementSchema>;
export type RehearsalAlternative = RehearsalNativeRun.Req.RehearsalAlternativeRef;
export const nativeOutcome = nativeResponseSchema("rehearsal.native-run");
type Outcome = z.infer<typeof nativeOutcome>;

// A cancelled recipe still owes proof if it opened a group. No whole-model scan is implied.
const checks = [
  "rollback-status",
  "document-not-modifiable",
  "document-dirty-state",
  "added-absent",
  "deleted-present",
];
export function standingOf({ state, reason, restoration: r }: Outcome) {
  const doubt = [
    state === "confirmed" && !r.opened && "no rehearsal group opened",
    r.rollbackSucceeded === false
      ? "rollback failed"
      : r.opened && !r.rollbackSucceeded && "rollback not proven",
    ...r.residue.map((x) => (x.uniqueId ? `${x.kind} ${x.uniqueId}` : x.kind)),
    r.opened && !r.confirmed && "restoration not confirmed",
    ...checks.filter((c) => r.opened && !r.checksPerformed.includes(c)).map((c) => `no ${c} check`),
  ].filter(Boolean);
  return state !== "incident" && doubt.length
    ? {
        state: "incident" as const,
        reason: `Revit reported ${state} with uncertain restoration: ${doubt.join(", ")}.`,
      }
    : { state, reason: reason ?? null };
}

// Only host metadata lives outside the generated outcome. A missing placement is history,
// never authority to build. No row stores a private Space staging token.
const metadata = z.object({
  run: z.uuid(),
  alternative: z.strictObject({ id: z.uuid(), revision: z.int().nonnegative() }),
  document: documentKeySchema,
  recipeSha256: rehearsalSha256Schema,
  inputs: z.array(workInputRefSchema),
  claimed: z.enum(["confirmed", "cancelled", "refused", "incident"]),
  placement: rehearsedPlacementSchema.nullish(),
  reason: z.string().nullable(),
  region: z.null(),
  observationId: rehearsalSha256Schema.nullable(),
  seq: z.int().positive(),
  recordedMs: z.int().nonnegative(),
});
export type RehearsalRun = Outcome & z.infer<typeof metadata>;

export const publicOutcome = (row: RehearsalRun) =>
  Struct.omit(row, [
    "document",
    "inputs",
    "claimed",
    "placement",
    "observationId",
    "seq",
    "recordedMs",
  ]);

export function decodeRun(value: string, key: string): RehearsalRun | null {
  try {
    const raw = JSON.parse(value);
    const meta = metadata.parse(raw);
    const outcome = nativeOutcome.parse(publicOutcome(raw));
    if (
      key !== meta.run ||
      meta.document !== outcome.documentKey ||
      (outcome.state === "confirmed" && meta.claimed !== "confirmed") ||
      standingOf(outcome).state !== outcome.state
    )
      return null;
    return { ...outcome, ...meta };
  } catch {
    return null;
  }
}
