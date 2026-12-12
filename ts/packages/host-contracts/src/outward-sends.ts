import { z } from "zod";

export const outwardSendSchema = z.strictObject({
  id: z.string(),
  service: z.literal("LlamaCloud"),
  file: z.string(),
  pages: z.string(),
  payer: z.enum(["personal-key", "firm-key", "unknown"]).default("unknown"),
  at: z.iso.datetime(),
});
export type OutwardSend = z.infer<typeof outwardSendSchema>;
