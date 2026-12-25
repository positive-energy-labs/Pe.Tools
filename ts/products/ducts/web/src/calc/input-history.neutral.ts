import { z } from "zod";

export const editMetaSchema = z.strictObject({
  label: z.string(),
  rowKey: z.string().nullable().optional(),
  clear: z.boolean().optional(),
  was: z.string().optional(),
  row: z
    .object({
      label: z.string(),
      section: z.enum(["units", "terminals", "parts", "rulings"]),
      ids: z.array(z.number()),
    })
    .optional(),
});
export type EditMeta = z.infer<typeof editMetaSchema>;

export function describeInputHistory({ label, ...meta }: EditMeta) {
  return { label, meta };
}
