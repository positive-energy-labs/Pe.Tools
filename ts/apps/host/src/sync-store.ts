/**
 * J5 · Stored sync occurrences: what `importSyncSpool` (`sync-handoff.ts`, the one ingest owner) committed
 * to `pe.db` (`kv` `sync_occ`, indexed per document) and the durable `BlobStore`. Everything here reads
 * host storage only, never the spool and never Revit: the Timeline's sync rows, the compare of two
 * occurrences by ID, and a missed or unreadable capture as a dated gap.
 */
import { documentBasisSchema, documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import {
  AuthorityDb,
  BlobStore,
  Refused,
  SpaceObservations,
  type CoreDb,
  type Sha256,
} from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { and, eq, gt, lt } from "drizzle-orm";
import { Effect, Option } from "effect";
import { z } from "zod";
import {
  decodeDigest,
  diffDigests,
  MixedScopeError,
  type DigestDiff,
  type ElementVersionDigest,
} from "./sync-digest.ts";

const { kv } = peDbSchema;
export const NS_RECORD = "sync_occ";
export const NS_DOCUMENT = "sync_occ_doc";

export const gapSchema = z.strictObject({
  fromRevision: z.int().nullable().default(null),
  toRevision: z.int(),
  reason: z.string().min(1),
  count: z.int().positive(),
});
export const outcomeSchema = z.enum(["captured", "no-change", "skipped", "failed", "unworkshared"]);

const syncOccurrenceSchema = z.strictObject({
  id: z.uuid(),
  document: documentKeySchema,
  /** ISO-8601 UTC instant the sync finished, as Revit stamped it. Display only; join by id or basis. */
  at: z.string(),
  before: documentBasisSchema,
  after: documentBasisSchema,
  status: z.enum(["succeeded", "cancelled", "failed"]),
  synchronizer: z.string().nullable(),
  gaps: z.array(gapSchema),
  capture: z.strictObject({
    outcome: outcomeSchema,
    reason: z.string().nullable(),
    scope: z.string().nullable(),
    contentId: z.string().nullable(),
    blob: z.strictObject({ sha256: z.string(), sizeBytes: z.int() }).nullable(),
    rows: z.int().nullable(),
    collectMs: z.int().nullable(),
  }),
  importedMs: z.int(),
});
export type SyncOccurrence = z.infer<typeof syncOccurrenceSchema>;

export const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
export const docHead = (document: DocumentKey) => JSON.stringify(document);
const prefixRange = (head: string) => and(gt(kv.key, `${head}|`), lt(kv.key, `${head}}`));
export const recordOf = (db: CoreDb, id: string) => {
  const row = db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, NS_RECORD), eq(kv.key, id)))
    .get();
  return row ? syncOccurrenceSchema.parse(JSON.parse(row.value)) : undefined;
};

/** Every imported sync of one document, oldest first. */
export const listSyncOccurrences = Effect.fn("SyncHandoff.list")(function* (document: DocumentKey) {
  const authority = yield* AuthorityDb;
  return yield* authority
    .read((db) =>
      db
        .select({ value: kv.value })
        .from(kv)
        .where(and(eq(kv.ns, NS_DOCUMENT), prefixRange(docHead(document))))
        .orderBy(kv.key)
        .all()
        .flatMap(({ value }) => {
          const record = recordOf(db, value);
          return record ? [record] : [];
        }),
    )
    .pipe(
      Effect.mapError(() => refused("sync.unavailable", 503, "Sync occurrences could not be read")),
    );
});

const getSyncOccurrence = Effect.fn("SyncHandoff.get")(function* (id: string) {
  const authority = yield* AuthorityDb;
  return yield* authority
    .read((db) => Option.fromUndefinedOr(recordOf(db, id)))
    .pipe(
      Effect.mapError(() => refused("sync.unavailable", 503, "Sync occurrence could not be read")),
    );
});

/**
 * The Timeline's sync rows for these document keys, each joined to the Space observations taken at
 * exactly its `After` basis (all four fields, `SpaceObservations.getByBasis`). Never joined by time.
 */
export const timelineSyncs = Effect.fn("SyncHandoff.timeline")(function* (
  documents: ReadonlyArray<DocumentKey>,
) {
  const observations = yield* SpaceObservations;
  const found = (yield* Effect.forEach(documents, listSyncOccurrences)).flat();
  return yield* Effect.forEach(found, (occurrence) =>
    observations.getByBasis(occurrence.after).pipe(
      Effect.map((records) => ({
        occurrence,
        observations: records.map((r) => r.observationId as string),
      })),
    ),
  );
});

/** A side of a compare that has no verified capture: dated by its own sync, never replaced by another. */
interface SyncCompareGap {
  readonly occurrenceId: string;
  readonly at: string | null;
  readonly reason: string;
}
export type SyncCompareResult =
  | {
      readonly status: "compared";
      readonly before: SyncOccurrence;
      readonly after: SyncOccurrence;
      readonly afterSource: string;
      readonly diff: DigestDiff;
    }
  | { readonly status: "gap"; readonly gaps: ReadonlyArray<SyncCompareGap> };

/**
 * Compare two sync captures by occurrence ID, from host storage only (zero Revit calls). A side whose
 * capture was not retained or whose bytes are missing or corrupt is a dated gap; mixed scopes refuse.
 */
export const compareSyncOccurrences = Effect.fn("SyncHandoff.compare")(function* (
  beforeId: string,
  afterId: string,
): Effect.fn.Return<SyncCompareResult, Refused, AuthorityDb | BlobStore> {
  const blobs = yield* BlobStore;
  const sides: Array<{ record: SyncOccurrence; digest: ElementVersionDigest }> = [];
  const gaps: SyncCompareGap[] = [];
  for (const id of [beforeId, afterId]) {
    const found = yield* getSyncOccurrence(id);
    if (Option.isNone(found)) {
      gaps.push({
        occurrenceId: id,
        at: null,
        reason: "No sync occurrence with this ID is stored.",
      });
      continue;
    }
    const record = found.value;
    const gap = (reason: string) => gaps.push({ occurrenceId: id, at: record.at, reason });
    if (!record.capture.blob) {
      gap(
        `This sync retained no capture (${record.capture.outcome}${record.capture.reason ? `: ${record.capture.reason}` : ""}).`,
      );
      continue;
    }
    const bytes = yield* blobs.get(record.capture.blob.sha256 as Sha256).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.catchIf(
        (e) => e.code === "corrupt",
        () => Effect.succeed("corrupt" as const),
      ),
      Effect.mapError(() =>
        refused("sync.unavailable", 503, "Sync capture bytes could not be read"),
      ),
    );
    if (bytes === undefined) gap("The retained capture bytes are missing.");
    else if (bytes === "corrupt") gap("The retained capture bytes are corrupt.");
    else sides.push({ record, digest: decodeDigest(bytes) });
  }
  if (gaps.length) return { status: "gap", gaps };
  const [before, after] = sides as [(typeof sides)[0], (typeof sides)[0]];
  // Two locals of one central have different document keys; the diff joins by unique ID only.
  try {
    return {
      status: "compared",
      before: before.record,
      after: after.record,
      afterSource: after.digest.source,
      diff: diffDigests(before.digest, after.digest),
    };
  } catch (error) {
    if (error instanceof MixedScopeError)
      return yield* refused("sync.mixed-scope", 409, error.message);
    throw error;
  }
});
