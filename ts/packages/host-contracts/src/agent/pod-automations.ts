import { z } from "zod";

const peaRunModeSchema = z.enum(["new_thread", "fresh_session", "continue"]);

export const peaRunRequestSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(32_000),
  title: z.string().trim().min(1).max(200).optional(),
  threadKey: z.string().trim().min(1).max(200).optional(),
  threadMode: peaRunModeSchema.optional(),
  modelSelection: z.unknown().optional(),
});

export const peaRunResultSchema = z.strictObject({
  threadId: z.string().min(1),
  reused: z.boolean(),
});
