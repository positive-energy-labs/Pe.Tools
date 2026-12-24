import { z } from "zod";
import { actorSchema, personKeySchema } from "./decision-key.ts";
import { uniqueIdSchema } from "./subject-code.ts";
import { SETTING_TIERS } from "./tiered-setting.ts";

export const cellTargetSchema = z.discriminatedUnion("at", [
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
]);
export type CellTarget = z.output<typeof cellTargetSchema>;
export const cellTargetId = (target: CellTarget): string =>
  JSON.stringify(
    target.at === "parameter"
      ? [target.at, target.element, target.parameter]
      : [target.at, target.tier, target.owner, ...target.path],
  );

export const editMetaSchema = z.strictObject({
  proposedBy: actorSchema,
  acceptedBy: personKeySchema.optional(),
  surface: z.strictObject({ kind: z.enum(["page", "route"]), id: z.string().min(1) }),
  gestureId: z.string().min(1),
  target: cellTargetSchema.optional(),
});
export type EditMeta = z.output<typeof editMetaSchema>;
