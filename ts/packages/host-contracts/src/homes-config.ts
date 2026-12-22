import { z } from "zod";

const absolutePath = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine(
    (path) => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.startsWith("/"),
    "an absolute path",
  );

export const homesConfigSchema = z.strictObject({
  firm: absolutePath.optional(),
  user: absolutePath.optional(),
});
export const homesPatchSchema = z.strictObject({
  firm: absolutePath.nullable().optional(),
  user: absolutePath.nullable().optional(),
});
export type HomesConfig = z.infer<typeof homesConfigSchema>;

const homeFoundValues = ["documents", "override", "config", "pointer", "default"] as const;

export const homesStatusSchema = z.strictObject({
  config: homesConfigSchema,
  homes: z.array(
    z.strictObject({
      tier: z.enum(["user", "project", "firm"]),
      path: z.string(),
      found: z.enum(homeFoundValues),
    }),
  ),
  firmNotice: z.string().nullable(),
});
