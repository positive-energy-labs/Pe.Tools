import { z } from "zod";
import { workHandleSchema } from "./command.ts";
import { actorSchema, personKeySchema } from "./decision-key.ts";
import type { RouteRefusal } from "./route-doc.ts";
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
  z.strictObject({
    at: z.literal("cell"),
    product: z.string().min(1),
    cell: z.string().min(1),
    subject: z.string().min(1).optional(),
  }),
]);
export type CellTarget = z.output<typeof cellTargetSchema>;
export const cellTargetId = (target: CellTarget): string =>
  JSON.stringify(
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

const cellWriteSchema = z.union([
  z.strictObject({ target: cellTargetSchema, text: z.string() }),
  z.strictObject({ target: cellTargetSchema, value: z.json() }),
  z.strictObject({ target: cellTargetSchema, clear: z.literal(true) }),
]);
export type CellWrite = z.output<typeof cellWriteSchema>;
export const cellEditRequestSchema = z.strictObject({
  product: z.string().min(1).optional(),
  edits: z.array(cellWriteSchema).min(1),
  seen: z.array(workHandleSchema),
  meta: editMetaSchema.omit({ target: true }),
  label: z.string().min(1).optional(),
});
export type CellEditRequest = z.output<typeof cellEditRequestSchema>;
export type CellRefusal = { readonly target: CellTarget; readonly reason: string };
export type CellEditResult =
  | { ok: true; gestureId: string; drafts: z.output<typeof workHandleSchema>[] }
  | (RouteRefusal & { cells: CellRefusal[] });
