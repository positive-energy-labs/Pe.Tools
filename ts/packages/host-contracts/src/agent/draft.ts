import { z } from "zod";
import { authorSchema, type Author } from "./author.ts";
import { canonicalRouteInput } from "./route-doc.ts";
import { type RouteStatePatch } from "./route-state.ts";

/*
 * One staged value per Work cell (ADR 0030 rule 8). The person and Pea write the same `edit`; the
 * host stamps `by`, `at` and `base`; the newest accepted write stands (last writer wins). There is
 * no suggestion lane: a Pea write is already the staged value, shown with its author. Undo is the
 * owner's Work journal restoring the earlier preimage, never a cleared value.
 *
 * Every route sets values, and an empty value is a value. Deleting the addressed property is
 * opt-in per route, kept only where a shipped consumer sets it (rulings 2026-09-18 16:00 #3): on a
 * route without it a delete rung is refused by the schema and has no type.
 */
const valueRung = <V extends z.ZodType>(value: V) =>
  z.object({ value, delete: z.never().optional() });
const deletableRung = <V extends z.ZodType>(value: V) =>
  z.object({ value: value.optional(), delete: z.literal(true).optional() });
const oneWrite = (rung: { value?: unknown; delete?: true }) =>
  (rung.delete === true) !== Object.hasOwn(rung, "value");
const ONE_WRITE = { error: "a rung sets a value or deletes the property: exactly one" };
export { authorSchema, type Author } from "./author.ts";
const CALLER_META = {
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
const CHANGE_META = { ...CALLER_META, by: authorSchema };
const valueCell = <V extends z.ZodType, E extends z.ZodRawShape>(value: V, extra: E) =>
  z
    .object({
      invalid: z.string().min(1).optional(),
      edit: valueRung(value)
        .extend(CHANGE_META)
        .extend(extra)
        .strict()
        .refine(oneWrite, ONE_WRITE)
        .nullish(),
    })
    .strict()
    .refine((cell) => !cell.invalid || cell.edit == null, "invalid cells cannot carry an edit");
const deletableCell = <V extends z.ZodType, E extends z.ZodRawShape>(value: V, extra: E) =>
  z
    .object({
      invalid: z.string().min(1).optional(),
      edit: deletableRung(value)
        .extend(CHANGE_META)
        .extend(extra)
        .strict()
        .refine(oneWrite, ONE_WRITE)
        .nullish(),
    })
    .strict()
    .refine((cell) => !cell.invalid || cell.edit == null, "invalid cells cannot carry an edit");

/** Caller edit input: attribution belongs only to the stored cell, never to the request. */
export function draftEditSchema<V extends z.ZodType, E extends z.ZodRawShape = {}>(
  value: V,
  options?: { deletable?: boolean; extend?: E },
): ReturnType<typeof callerEdit<V, E>>;
export function draftEditSchema(
  value: z.ZodType,
  { deletable = false, extend = {} }: { deletable?: boolean; extend?: z.ZodRawShape } = {},
) {
  return callerEdit(value, { deletable, extend });
}
const callerEdit = <V extends z.ZodType, E extends z.ZodRawShape>(
  value: V,
  { deletable, extend }: { deletable: boolean; extend: E },
) =>
  deletable
    ? deletableRung(value).extend(CALLER_META).extend(extend).strict().refine(oneWrite, ONE_WRITE)
    : valueRung(value).extend(CALLER_META).extend(extend).strict().refine(oneWrite, ONE_WRITE);

/** One staged edit; domain metadata (`extend`) may ride on it. */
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

/** What a rung writes: a value, or the deletion of the addressed property. */
export interface Rung {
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
};
export interface CellLike {
  edit?: Change | null | undefined;
}

/**
 * Every way a cell changes. `set` and `clear` are any author's; `retire` is the host's alone, after
 * proven native success. A `set` equal to `baseline` stages nothing (the cell resolves to the model).
 * `baseline` omitted means the caller already diffed against its own baseline (Family's draft).
 */
export type CellWrite =
  | { kind: "set"; rung: Rung; baseline?: Rung }
  | { kind: "clear" }
  | { kind: "retire"; consumedAt: number; writtenAt: number | null };

/**
 * Whether two rungs write the same thing: canonical JSON of value and delete, never identity, and
 * never note or confidence. Absent on either side is not equal. Every reader compares rungs by this.
 */
export const sameValue = (a: Rung | null | undefined, b: Rung | null | undefined) =>
  a != null &&
  b != null &&
  canonicalRouteInput({ value: a.value, delete: a.delete === true }) ===
    canonicalRouteInput({ value: b.value, delete: b.delete === true });
const rungOf = (rung: Rung): Rung =>
  rung.delete === true ? { delete: true } : { value: rung.value };

/**
 * The only way anything writes a cell: the patch one write makes at `[...cellsPath, key, "edit"]`.
 * `retire` clears only the exact edit the plan consumed, by identity: the Work revision that last
 * wrote the cell (`writtenAt`, null when history no longer reaches back) is at or before the one the
 * plan read (`consumedAt`). A later write survives, an equal value re-staged included.
 */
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

export function editedEntries<TCell extends CellLike>(
  cells: Record<string, TCell>,
): [string, TCell][] {
  return Object.entries(cells).filter(([, cell]) => cell.edit != null);
}
