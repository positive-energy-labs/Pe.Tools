import { z } from "zod";
import { workHandleSchema } from "./command.ts";
import { cellTargetSchema, editMetaSchema, type CellTarget } from "./edit-meta.ts";
import { parameterTargetSchema } from "./schedule-grid-data.ts";
import type { RouteRefusal } from "./route-doc.ts";

const observed = parameterTargetSchema.optional();
const cellWriteSchema = z.union([
  z.strictObject({ target: cellTargetSchema, observed, text: z.string() }),
  z.strictObject({ target: cellTargetSchema, observed, value: z.json() }),
  z.strictObject({ target: cellTargetSchema, observed, clear: z.literal(true) }),
  z.strictObject({ target: cellTargetSchema, drop: z.literal(true) }),
  z.strictObject({
    target: cellTargetSchema,
    review: z.enum(["accept", "reject"]),
    expectedVersion: z.string().min(1).optional(),
  }),
]);
export type CellWrite = z.output<typeof cellWriteSchema>;
export const cellEditRequestSchema = z.strictObject({
  asked: z.literal(true).optional(),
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
  partial: z.literal(true).optional(),
});
export type CellEditRequest = z.output<typeof cellEditRequestSchema>;
export type CellRefusal = { readonly target: CellTarget; readonly reason: string };
export type CellEditResult =
  | {
      ok: true;
      gestureId: string;
      drafts: z.output<typeof workHandleSchema>[];
      kept?: string[];
      cells?: CellRefusal[];
    }
  | (RouteRefusal & { cells: CellRefusal[] });
