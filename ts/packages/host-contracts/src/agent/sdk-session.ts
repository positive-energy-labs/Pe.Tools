import { z } from "zod";

export const sdkSessionSelectionSchema = z.union([
  z.strictObject({ id: z.string().min(1) }),
  z.strictObject({ pid: z.number().int().positive() }),
]);
export type SdkSessionSelection = z.infer<typeof sdkSessionSelectionSchema>;

export const sdkSessionReferenceSchema = z.strictObject({
  session: z.string().min(1),
  processIncarnation: z.strictObject({
    pid: z.number().int().positive(),
    startedAt: z.number().int().positive(),
  }),
});
