import { z } from "zod";

const navigationRowSchema = z.object({
  id: z.string(),
  route: z.string(),
  label: z.string(),
  context: z.string(),
  state: z.string(),
  url: z.string().startsWith("/").nullable(),
  reason: z.string().nullable(),
  revision: z.number().int().nonnegative().nullable(),
});

export const navigationSnapshotSchema = z.object({
  observedAt: z.string(),
  works: z.array(navigationRowSchema.extend({ staged: z.number().int().nonnegative() })),
  observations: z.array(z.string()),
  truncated: z.boolean(),
});
