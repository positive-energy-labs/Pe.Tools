import { z } from "zod";
export const blobRefSchema = z.strictObject({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().nonnegative(),
  fileName: z.string(),
});

export const blobUploadSchema = z.strictObject({
  fileName: z.string().min(1),
  base64: z
    .string()
    .min(1)
    .refine(
      (value) => value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value),
      "Expected base64 bytes",
    ),
});
