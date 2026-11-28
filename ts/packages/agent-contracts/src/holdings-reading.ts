import { z } from "zod";
import { documentKeySchema } from "./document-key.ts";
import { sdkSessionSelectionSchema } from "./sdk-session.ts";

export const holdingsReadingSchema = z.strictObject({
  kind: z.literal("sdk"),
  read: z.literal("holdings"),
  section: z.enum(["elements", "worksets"]).default("elements"),
  session: sdkSessionSelectionSchema,
  processStartUtc: z.iso.datetime(),
  key: documentKeySchema,
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(300).optional(),
});
export type HoldingsReading = z.infer<typeof holdingsReadingSchema>;
