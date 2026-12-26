import { z } from "zod";
import { canonicalTargetKey, canonicalTargetSchema } from "./canonical-target.ts";
import { actorSchema, personKeySchema } from "./decision-key.ts";
import { uniqueIdSchema } from "./subject-code.ts";
import { SETTING_TIERS } from "./tiered-setting.ts";

export const cellTargetSchema = z.union([
  z.strictObject({ at: z.literal("parameter"), canonical: canonicalTargetSchema }),
  z.strictObject({
    at: z.literal("parameter"),
    element: uniqueIdSchema,
    parameter: z.string().min(1),
  }),
  z.strictObject({
    at: z.literal("setting"),
    tier: z.enum(SETTING_TIERS),
    owner: z.string().min(1),
    path: z.array(z.string().min(1)).min(1).readonly(),
  }),
  z.strictObject({
    at: z.literal("cell"),
    product: z.string().min(1),
    cell: z.string().min(1),
    subject: z.string().min(1).optional(),
  }),
]);
export type CellTarget = z.output<typeof cellTargetSchema>;
export const cellTargetId = (target: CellTarget): string =>
  "canonical" in target
    ? canonicalTargetKey(target.canonical)
    : JSON.stringify(
        target.at === "parameter"
          ? [target.at, target.element, target.parameter]
          : target.at === "setting"
            ? [target.at, target.tier, target.owner, ...target.path]
            : [target.at, target.product, target.cell, ...(target.subject ? [target.subject] : [])],
      );

export const editMetaSchema = z.strictObject({
  proposedBy: actorSchema,
  acceptedBy: personKeySchema.optional(),
  surface: z.strictObject({ kind: z.enum(["page", "route"]), id: z.string().min(1) }),
  gestureId: z.string().min(1),
  target: cellTargetSchema.optional(),
});
export type EditMeta = z.output<typeof editMetaSchema>;
