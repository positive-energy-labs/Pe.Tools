import { documentActTargetSchema, refusalCodes } from "@pe/host-contracts/agent";
import { z } from "zod";

export const refusalSchema = z.strictObject({
  code: z.enum(refusalCodes),
  door: z.string(),
  reason: z.string(),
  remedy: z.string().optional(),
  lifetime: documentActTargetSchema.optional(),
});
export type Refusal = z.infer<typeof refusalSchema>;
