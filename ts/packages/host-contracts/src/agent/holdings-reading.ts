import { z } from "zod";
import { documentKeySchema } from "./document-key.ts";

export const holdingsReadingSchema = z.strictObject({
  kind: z.literal("sdk"),
  read: z.literal("holdings"),
  section: z.enum(["elements", "worksets"]).default("elements"),
  key: documentKeySchema,
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(300).optional(),
});
export type HoldingsReading = z.infer<typeof holdingsReadingSchema>;
