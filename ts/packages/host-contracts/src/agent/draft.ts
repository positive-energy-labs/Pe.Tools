import { z } from "zod";
import { authorSchema, type Author } from "./author.ts";
import { canonicalRouteInput } from "./route-doc.ts";

export const routeStatePatchSchema = z.strictObject({
  path: z.array(z.union([z.string(), z.number()]), {
    error: 'must be a segment array, e.g. ["scope","edit"]',
  }),
  value: z.unknown().optional(),
});
export type RouteStatePatch = z.infer<typeof routeStatePatchSchema>;

const valueRung = <V extends z.ZodType>(value: V) =>
  z.object({ value, delete: z.never().optional() });
export const deletableRung = <V extends z.ZodType>(value: V) =>
  z.object({ value: value.optional(), delete: z.literal(true).optional() });
export const oneWrite = (rung: { readonly [key: string]: unknown }) =>
  (rung.delete === true) !== Object.hasOwn(rung, "value");
export const ONE_WRITE = { error: "a rung sets a value or deletes the property: exactly one" };
export { authorLabel, authorSchema, type Author } from "./author.ts";
export const CALLER_META = {
  ref: z
    .string()
    .min(1)
    .refine((value) => value.trim().length > 0, "cite a nonempty evidence ref")
    .optional(),
  at: z.string().nullable().optional(),
  base: z.number().int().nonnegative().nullable().optional(),
  note: z.string().nullish(),
  confidence: z.enum(["high", "low"]).nullish(),
};
export const HOST_STAMPS = ["by", "at", "base", "acceptedBy", "gesture", "asked"] as const;
const CHANGE_META = {
  ...CALLER_META,
  by: authorSchema,
  acceptedBy: authorSchema.optional(),
  asked: z.literal(true).optional(),
  gesture: z.string().min(1).optional(),
};
const cellOf = <S extends z.ZodRawShape>(held: z.ZodObject<S, z.core.$strict>) =>
  z
    .object({
      invalid: z.string().min(1).optional(),
      edit: held.refine(oneWrite, ONE_WRITE).nullish(),
      suggestion: held.refine(oneWrite, ONE_WRITE).optional(),
    })
    .strict()
    .refine(
      (cell) => !cell.invalid || (cell.edit == null && !cell.suggestion),
      "invalid cells cannot carry an edit",
    );
const valueCell = <V extends z.ZodType, E extends z.ZodRawShape>(value: V, extra: E) =>
  cellOf(valueRung(value).extend(CHANGE_META).extend(extra).strict());
const deletableCell = <V extends z.ZodType, E extends z.ZodRawShape>(value: V, extra: E) =>
  cellOf(deletableRung(value).extend(CHANGE_META).extend(extra).strict());

export function draftCellSchema<V extends z.ZodType, E extends z.ZodRawShape = {}>(
  value: V,
  options?: { deletable?: false; extend?: E },
): ReturnType<typeof valueCell<V, E>>;
export function draftCellSchema<V extends z.ZodType, E extends z.ZodRawShape = {}>(
  value: V,
  options: { deletable: true; extend?: E },
): ReturnType<typeof deletableCell<V, E>>;
export function draftCellSchema(
  value: z.ZodType,
  { deletable = false, extend = {} }: { deletable?: boolean; extend?: z.ZodRawShape } = {},
) {
  return deletable ? deletableCell(value, extend) : valueCell(value, extend);
}

interface Rung {
  value?: unknown;
  delete?: true;
}

export type Change = Rung & {
  by?: Author;
  ref?: string;
  at?: string | null;
  base?: number | null;
  note?: string | null;
  confidence?: "high" | "low" | null;
  acceptedBy?: Author;
  gesture?: string;
  asked?: true;
};
export const cellEditVersion = (edit: Change): string => canonicalRouteInput(edit);
export const unreviewed = <E extends Pick<Change, "by" | "acceptedBy" | "asked">>(
  edit: E | null | undefined,
): edit is E & { by: "pea" } => edit?.by === "pea" && edit.acceptedBy === undefined && !edit.asked;
export function withoutSuggestions<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => withoutSuggestions(item)) as T;
  if ("suggestion" in value || "edit" in value) {
    if (!("suggestion" in value)) return value;
    const { suggestion: _, ...rest } = value as Record<string, unknown>;
    return rest as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = withoutSuggestions(v);
  return out as T;
}
export const suggestionsLeftWaitingText = (count: number): string =>
  `${count} ${count === 1 ? "suggestion" : "suggestions"} left waiting`;
export interface CellLike {
  edit?: Change | null | undefined;
  suggestion?: Change;
}

type CellWrite =
  | { kind: "set"; rung: Rung; baseline?: Rung }
  | { kind: "clear" }
  | { kind: "retire"; consumedAt: number; writtenAt: number | null };

export const sameValue = (a: Rung | null | undefined, b: Rung | null | undefined) =>
  a != null &&
  b != null &&
  canonicalRouteInput({ value: a.value, delete: a.delete === true }) ===
    canonicalRouteInput({ value: b.value, delete: b.delete === true });
const rungOf = (rung: Rung): Rung =>
  rung.delete === true ? { delete: true } : { value: rung.value };

export function cellPatches(
  cellsPath: readonly string[],
  key: string,
  cell: CellLike,
  write: CellWrite,
): RouteStatePatch[] {
  const edit = (value: unknown): RouteStatePatch[] => [
    { path: [...cellsPath, key, "edit"], value },
  ];
  switch (write.kind) {
    case "set":
      return edit(sameValue(write.rung, write.baseline) ? null : rungOf(write.rung));
    case "clear":
      return edit(null);
    case "retire":
      return cell.edit != null && write.writtenAt !== null && write.writtenAt <= write.consumedAt
        ? edit(null)
        : [];
  }
}
