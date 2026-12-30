import {
  documentBasisSchema,
  documentKeySchema,
  type DocumentKey,
  type RefusalCode,
} from "@pe/host-contracts/agent";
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

export const refused = (problem: RefusalCode, status: number, message: string) =>
  new Refused({ next: { kind: "again" }, problem, status, message });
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

export function datedSyncs(db: CoreDb, fromMs: number, toMs: number) {
  const rows = db
    .select({ id: kv.key, value: kv.value })
    .from(kv)
    .where(eq(kv.ns, NS_RECORD))
    .orderBy(kv.key)
    .all();
  const occurrences: { record: SyncOccurrence; at: number }[] = [];
  let skippedSyncs = 0;
  for (const { id, value } of rows) {
    try {
      const record = syncOccurrenceSchema.parse(JSON.parse(value));
      const at = Date.parse(record.at);
      if (record.id !== id || !Number.isSafeInteger(at) || new Date(at).toISOString() !== record.at)
        skippedSyncs++;
      else if (at >= fromMs && at < toMs) occurrences.push({ record, at });
    } catch {
      skippedSyncs++;
    }
  }
  return { occurrences, skippedSyncs };
}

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

export type CaptureState = "retained" | "none" | "missing" | "corrupt";
const captureOf = Effect.fn("SyncHandoff.capture")(function* (record: SyncOccurrence) {
  if (!record.capture.blob) return { state: "none" as const, bytes: null };
  const blobs = yield* BlobStore;
  const read = yield* blobs.get(record.capture.blob.sha256 as Sha256).pipe(
    Effect.map(Option.getOrNull),
    Effect.catchIf(
      (e) => e.code === "corrupt",
      () => Effect.succeed("corrupt" as const),
    ),
    Effect.mapError(() => refused("sync.unavailable", 503, "Sync capture bytes could not be read")),
  );
  return read === null
    ? { state: "missing" as const, bytes: null }
    : read === "corrupt"
      ? { state: "corrupt" as const, bytes: null }
      : { state: "retained" as const, bytes: read };
});
export const captureGapReason = (
  record: SyncOccurrence,
  state: Exclude<CaptureState, "retained">,
) =>
  state === "none"
    ? `This sync retained no capture (${record.capture.outcome}${record.capture.reason ? `: ${record.capture.reason}` : ""}).`
    : `The retained capture bytes are ${state}.`;

export const timelineSyncs = Effect.fn("SyncHandoff.timeline")(function* (
  documents: ReadonlyArray<DocumentKey>,
) {
  const observations = yield* SpaceObservations;
  const found = (yield* Effect.forEach(documents, listSyncOccurrences)).flat();
  return yield* Effect.forEach(found, (occurrence) =>
    Effect.all({
      records: observations.getByBasis(occurrence.after),
      capture: captureOf(occurrence),
    }).pipe(
      Effect.map(({ records, capture }) => ({
        occurrence,
        observations: records.map((r) => r.observationId as string),
        capture: capture.state,
      })),
    ),
  );
});

const ANOTHER_SYNC =
  'Choose another sync row whose captureOutcome is "captured" or "no-change" from route:reads.value { read: "shell.activity" }.';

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

export const compareSyncOccurrences = Effect.fn("SyncHandoff.compare")(function* (
  beforeId: string,
  afterId: string,
): Effect.fn.Return<SyncCompareResult, Refused, AuthorityDb | BlobStore> {
  const sides: Array<{ record: SyncOccurrence; digest: ElementVersionDigest }> = [];
  const gaps: SyncCompareGap[] = [];
  const records = [
    [beforeId, yield* getSyncOccurrence(beforeId)],
    [afterId, yield* getSyncOccurrence(afterId)],
  ] as const;
  const [first, second] = records.flatMap(([, found]) =>
    Option.isSome(found) ? [found.value] : [],
  );
  if (first && second && first.after.source !== second.after.source)
    return yield* refused(
      "selection.document-mismatch",
      409,
      `Sync ${beforeId} is of Source ${first.after.source} and sync ${afterId} of Source ${second.after.source}: two models' syncs do not compare. Choose two rows with the same after.source.`,
    );
  for (const [id, found] of records) {
    if (Option.isNone(found)) {
      gaps.push({
        occurrenceId: id,
        at: null,
        reason:
          'Pe kept no sync with this id on this PC. Find sync ids in rows with source "sync" from route:reads.value { read: "shell.activity" }. If the model has none, it is not workshared, or Pe was not running in Revit when it was synchronized. Two syncs made with Pe running can be compared.',
      });
      continue;
    }
    const record = found.value;
    const capture = yield* captureOf(record);
    if (capture.state === "retained") sides.push({ record, digest: decodeDigest(capture.bytes) });
    else
      gaps.push({
        occurrenceId: id,
        at: record.at,
        reason: `${captureGapReason(record, capture.state)} ${ANOTHER_SYNC}`,
      });
  }
  if (gaps.length) return { status: "gap", gaps };
  const [before, after] = sides as [(typeof sides)[0], (typeof sides)[0]];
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
      return yield* refused("sync.mixed-scope", 409, `${error.message} ${ANOTHER_SYNC}`);
    throw error;
  }
});
