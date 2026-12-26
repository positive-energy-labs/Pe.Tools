import { z } from "zod";
import { workHandleSchema } from "./command.ts";
import { cellTargetSchema, editMetaSchema, type CellTarget } from "./edit-meta.ts";
import type { RouteRefusal } from "./route-doc.ts";

const cellWriteSchema = z.union([
  z.strictObject({ target: cellTargetSchema, text: z.string() }),
  z.strictObject({ target: cellTargetSchema, value: z.json() }),
  z.strictObject({ target: cellTargetSchema, clear: z.literal(true) }),
  z.strictObject({ target: cellTargetSchema, drop: z.literal(true) }),
  z.strictObject({
    target: cellTargetSchema,
    review: z.enum(["accept", "reject"]),
    expectedVersion: z.string().min(1).optional(),
  }),
]);
export type CellWrite = z.output<typeof cellWriteSchema>;
export const cellEditRequestSchema = z.strictObject({
  product: z.string().min(1).optional(),
  into: z
    .discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("live") }),
      z.strictObject({ kind: z.literal("alternative"), id: z.uuid() }),
    ])
    .optional(),
  edits: z.array(cellWriteSchema).min(1),
  seen: z.array(workHandleSchema),
  meta: editMetaSchema.pick({ surface: true, gestureId: true }),
  label: z.string().min(1).optional(),
});
export type CellEditRequest = z.output<typeof cellEditRequestSchema>;
export type CellRefusal = { readonly target: CellTarget; readonly reason: string };
export type CellEditResult =
  | { ok: true; gestureId: string; drafts: z.output<typeof workHandleSchema>[] }
  | (RouteRefusal & { cells: CellRefusal[] });
