import { z } from "zod";
export const pluginStatusSchema = z.strictObject({
  id: z.string().min(1),
  status: z.enum(["active", "disabled", "error"]),
  error: z.string().optional(),
});
