import { z } from "zod";
export const firmOwner = z.string().regex(/^[a-z0-9][a-z0-9.-]*$/i);
const noSharedRoot = z.strictObject({ refused: z.literal("no-shared-root") });
const firmFileSchema = z.union([
  z.strictObject({
    path: z.string(),
    json: z.unknown().optional(),
    error: z.string().optional(),
  }),
  noSharedRoot,
]);
export type FirmFile = z.output<typeof firmFileSchema>;
export type FirmValue<T> =
  | {
      firm: T;
      path: string;
      present: boolean;
      error?: string;
    }
  | z.output<typeof noSharedRoot>;
export function resolveFirm<T>(file: FirmFile, schema: z.ZodType<T>, seed: T): FirmValue<T> {
  if ("refused" in file) return file;
  const fallback = (error?: string) => ({
    firm: seed,
    path: file.path,
    present: false,
    ...(error === undefined ? {} : { error }),
  });
  if (file.error !== undefined) return fallback(file.error);
  if (!("json" in file)) return fallback();
  const parsed = schema.safeParse(file.json);
  return parsed.success
    ? { firm: parsed.data, path: file.path, present: true }
    : fallback(parsed.error.message);
}
