import { z } from "zod";

export type ReadingName = `${string}.${string}`;
export const readingNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/) as unknown as z.ZodType<ReadingName, string>;

export const readingValueSchema = z.strictObject({
  value: z.union([z.number(), z.string(), z.boolean(), z.null()]),
  unit: z.string().min(1).optional(),
});
export type ReadingValue = z.output<typeof readingValueSchema>;
const readingFieldSchema = z.strictObject({
  label: z.string().min(1).optional(),
  unit: z.string().min(1).optional(),
  tolerance: z.number().nonnegative().optional(),
});
export const readingDeclarationSchema = z.strictObject({
  fields: z.record(z.string().min(1), readingFieldSchema),
});
export type ReadingDeclaration = z.output<typeof readingDeclarationSchema>;

export const within = (a: unknown, b: unknown, tolerance = 0): boolean =>
  typeof a === "number" && typeof b === "number" ? Math.abs(a - b) <= tolerance : a === b;

type ReadingRow = Readonly<Record<string, ReadingValue>>;
type ReadingChange = {
  readonly field: string;
  readonly recorded: ReadingValue;
  readonly current: ReadingValue;
};
export type ReadingCheck =
  | { readonly state: "unchanged" }
  | { readonly state: "changed"; readonly changes: readonly ReadingChange[] }
  | { readonly state: "cant-check"; readonly reason: string };

export function checkReading(
  declaration: ReadingDeclaration,
  recorded: ReadingRow,
  current: ReadingRow | null,
): ReadingCheck {
  if (current === null)
    return { state: "cant-check", reason: "the reading cannot be produced on this machine" };
  const changes: ReadingChange[] = [];
  for (const [field, was] of Object.entries(recorded)) {
    const now = current[field];
    if (!declaration.fields[field] || !now)
      return { state: "cant-check", reason: `the reading no longer has the field ${field}` };
    if (was.unit !== now.unit)
      return {
        state: "cant-check",
        reason: `${field} was recorded in ${was.unit ?? "no unit"} and now reads in ${now.unit ?? "no unit"}`,
      };
    if (!within(was.value, now.value, declaration.fields[field].tolerance))
      changes.push({ field, recorded: was, current: now });
  }
  return changes.length ? { state: "changed", changes } : { state: "unchanged" };
}

export const inputsCheckSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unchanged") }),
  z.object({
    state: z.literal("changed"),
    changes: z.array(
      z.object({
        label: z.string(),
        field: z.string(),
        recorded: readingValueSchema,
        current: readingValueSchema,
      }),
    ),
  }),
  z.object({ state: z.literal("cant-check"), reason: z.string() }),
]);
export type InputsCheck = z.output<typeof inputsCheckSchema>;
