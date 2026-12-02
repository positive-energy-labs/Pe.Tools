import { z } from "zod";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";
import { registerRowSchema, type RegisterRow } from "./notice-feed.ts";
import { navigationSnapshotSchema } from "./navigation.ts";
import { jsonValue, placeSchema } from "./places.ts";

export const shellDomains = ["Machine", "Inventory", "Places", "Threads", "Work", "Runs"] as const;
export type ShellDomain = (typeof shellDomains)[number];
const domain = z.enum(shellDomains);
const counter = z.int().nonnegative();
export const shellBasisSchema = z.strictObject({
  incarnation: counter,
  epoch: counter,
  rev: counter,
});
export type ShellBasis = z.infer<typeof shellBasisSchema>;
export const shellVectorSchema = z.record(domain, shellBasisSchema);
export type ShellVector = z.infer<typeof shellVectorSchema>;
const reads = z.partialRecord(domain, shellBasisSchema);

/**
 * One row's delivered or read mark. A chat's names the furthest run it reached, by the engine's run
 * number in that chat, so a mark only moves forward: republishing an earlier run notifies nothing,
 * and two runs that end at the same moment are still two runs. Every other row keeps the revision
 * it reached.
 */
export const rowMarkSchema = z.union([
  counter,
  z.strictObject({ run: z.string().min(1), ordinal: counter }),
]);
export type RowMark = z.infer<typeof rowMarkSchema>;

/** The one rule host and web share: a chat run is covered by its own mark or any later run's. */
export function markCovers(
  mark: RowMark | undefined,
  row: Pick<RegisterRow, "revision" | "run">,
): boolean {
  if (row.run)
    return (
      typeof mark === "object" &&
      (mark.ordinal > row.run.ordinal ||
        (mark.ordinal === row.run.ordinal && mark.run === row.run.id))
    );
  return (typeof mark === "number" ? mark : -1) >= row.revision;
}

export const shellRunsSchema = z.strictObject({
  rows: z.array(registerRowSchema),
  delivered: z.record(z.string(), rowMarkSchema),
  seen: z.record(z.string(), rowMarkSchema),
  delivery: z.strictObject({ tray: z.boolean(), looking: z.array(z.string()) }),
});
export type ShellRuns = z.infer<typeof shellRunsSchema>;
export const shellWorkSchema = navigationSnapshotSchema.omit({ threads: true });

const placeReads = z.strictObject({});
const placeId = placeSchema.shape.id;
const at = placeSchema.shape.at;
/**
 * Place acts carry no row: each is the person's (or Pea's), made when they made it, and the host
 * applies it to the row as it stands (`PlaceStore.tla`). The row is the one store of a Place's
 * fields; a window's address only names the Place.
 */
const placeActSchemas = [
  /**
   * An opener: a link with fields and no live Place (a paste, a bookmark, a Page's link, Pea's
   * open). The host shows the newest Place with this binding (route, document, Work, and a Page's
   * `page`), its fields replaced by `fields` when they are given, or enrolls one as `id`. The
   * document must be one the roster holds.
   */
  z.strictObject({
    kind: z.literal("open-place"),
    reads: placeReads,
    id: placeId,
    route: placeSchema.shape.route,
    document: placeSchema.shape.document,
    work: placeSchema.shape.work,
    fields: placeSchema.shape.fields.optional(),
    at,
  }),
  /** A copy of Place `id`'s row as the host holds it, as a new Place `copy`. */
  z.strictObject({
    kind: z.literal("duplicate-place"),
    reads: placeReads,
    id: placeId,
    copy: placeId,
    at,
  }),
  /**
   * Place `id` is now on `document`. The fields its old document owned reset to their defaults;
   * nothing is remembered per document.
   */
  z.strictObject({
    kind: z.literal("retarget-place"),
    reads: placeReads,
    id: placeId,
    document: documentKeySchema,
    at,
  }),
  /**
   * A person's (or Pea's) field change on Place `id`: each named field set to its value, or reset
   * (`null`; a field whose default is `null` resets either way). `on` is the document the person saw the Place on and `basis` the length of the Save As
   * journal their window had seen: the host saves the patch while the row is on `on`, as the Save
   * Ases after `basis` renamed it, and refuses it `moved` otherwise. A patch never moves a Place.
   */
  z.strictObject({
    kind: z.literal("patch-place"),
    reads: placeReads,
    id: placeId,
    on: documentKeySchema.nullable(),
    basis: counter,
    patch: z.record(z.string().min(1).max(128), jsonValue),
    at,
  }),
  z.strictObject({ kind: z.literal("close-place"), reads: placeReads, id: placeId }),
] as const;
export type PlaceAct = z.infer<(typeof placeActSchemas)[number]>;

export const shellActSchema = z.discriminatedUnion("kind", [
  ...placeActSchemas,
  z.strictObject({ kind: z.literal("select-thread"), reads, thread: z.string().min(1).nullable() }),
  z.strictObject({
    kind: z.literal("see"),
    mark: z.enum(["delivered", "seen"]),
    reads,
    items: z
      .array(
        z.strictObject({
          id: z.string().min(1),
          revision: counter,
          /** The row's run (`RegisterRow.run.id`), null for a row that is not a chat run: required,
           *  so a sender cannot mark a run delivered or read without naming it. */
          run: z.string().min(1).nullable(),
        }),
      )
      .min(1)
      .max(200),
  }),
]);
export type ShellAct = z.infer<typeof shellActSchema>;

export const shellActReads = {
  "open-place": [],
  "duplicate-place": [],
  "retarget-place": [],
  "patch-place": [],
  "close-place": [],
  "select-thread": ["Threads"],
  see: ["Runs"],
  native: ["Inventory"],
} as const satisfies Record<ShellAct["kind"] | "native", readonly ShellDomain[]>;

const placeCommitSchemas = [
  z.strictObject({
    kind: z.literal("place-saved"),
    bases: shellVectorSchema,
    place: placeSchema,
  }),
  z.strictObject({
    kind: z.literal("place-closed"),
    bases: shellVectorSchema,
    next: placeSchema.nullable(),
  }),
] as const;
export type PlaceCommit = z.infer<(typeof placeCommitSchemas)[number]>;

export const shellActResultSchema = z.discriminatedUnion("kind", [
  ...placeCommitSchemas,
  z.strictObject({ kind: z.literal("committed"), bases: shellVectorSchema }),
  z.discriminatedUnion("reason", [
    z.strictObject({
      kind: z.literal("refused"),
      reason: z.enum([
        "read-set",
        "stale-basis",
        "stale-revision",
        "stale-fence",
        "closed",
        "ambiguous",
        "missing",
        "place-limit",
        /** A patch's Place moved to another document after the person made it. */
        "moved",
      ]),
    }),
    z.strictObject({
      kind: z.literal("refused"),
      reason: z.literal("invalid-place-link"),
      error: z.string(),
    }),
  ]),
]);
export type ShellActResult = z.infer<typeof shellActResultSchema>;
export type ShellActRefusal = Extract<ShellActResult, { kind: "refused" }>;
export const shellDispatchFenceSchema = z.strictObject({ reads, target: documentActTargetSchema });
export type ShellDispatchFence = z.infer<typeof shellDispatchFenceSchema>;

export const shellOutcomeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("success"), value: z.unknown() }),
  z.strictObject({ kind: z.literal("failure"), error: z.string() }),
]);
export const shellFrameSchema = z.strictObject({
  domain,
  basis: shellBasisSchema,
  vector: shellVectorSchema,
  outcome: shellOutcomeSchema,
});
export type ShellFrame = z.infer<typeof shellFrameSchema>;
export const shellTransferSchema = z.strictObject({
  kind: z.enum(["full", "delta"]),
  sequence: counter,
  frames: z.array(shellFrameSchema).min(1).max(shellDomains.length),
});
export type ShellTransfer = z.infer<typeof shellTransferSchema>;
export type ShellCut = Readonly<Record<ShellDomain, ShellFrame>>;
