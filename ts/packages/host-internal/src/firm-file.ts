import { z } from "zod";
/** A firm owner names one file under the firm root; no separators, so no path escapes it. */
export const firmOwner = z.string().regex(/^[a-z0-9][a-z0-9.-]*$/i);
/** No firm home (ADR 0037): the firm file has no home, so its read refuses. The code keeps its first name. */
const noSharedRoot = z.strictObject({ refused: z.literal("no-shared-root") });
/** The file as read: absent (no json), unreadable or malformed (error), its parsed JSON, or refused. */
const firmFileSchema = z.union([
  z.strictObject({
    path: z.string(),
    json: z.unknown().optional(),
    error: z.string().optional(),
  }),
  noSharedRoot,
]);
export type FirmFile = z.output<typeof firmFileSchema>;
/** The decoded layer, or the refusal: a reader that runs anyway runs on its named seed and says so. */
export type FirmValue<T> =
  | {
      firm: T;
      path: string;
      /** False when the seed stands in; `error` says why when the file exists and was not used. */
      present: boolean;
      error?: string;
    }
  | z.output<typeof noSharedRoot>;
/** Each value carries its source: the firm file when it decodes, else the engine default (seed). */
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
