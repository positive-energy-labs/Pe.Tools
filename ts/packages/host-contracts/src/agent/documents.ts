import { z } from "zod";

export const composerDocumentSourceSchema = z.enum(["open", "recent", "cloud"]);
export const cloudDocumentsStatusSchema = z.enum([
  "disabled",
  "needs-revit",
  "loading",
  "ready",
  "error",
]);

export const composerDocumentSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  source: composerDocumentSourceSchema,
  cloud: z.boolean(),
  year: z.number().int().nullable(),
  path: z.string(),
  selector: z.string().min(1),
  reference: z.string().min(1),
  isActive: z.boolean().optional(),
  isFamily: z.boolean().optional(),
  session: z.string().optional(),
});

export const composerDocumentsResponseSchema = z.strictObject({
  documents: z.array(composerDocumentSchema),
  cloudStatus: cloudDocumentsStatusSchema,
});

export type ComposerDocument = z.infer<typeof composerDocumentSchema>;
export type CloudDocumentsStatus = z.infer<typeof cloudDocumentsStatusSchema>;
export type ComposerDocumentsResponse = z.infer<typeof composerDocumentsResponseSchema>;
