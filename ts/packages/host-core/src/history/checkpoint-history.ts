import {
  documentKeySchema,
  parseWorkKey,
  statelessReadResponse,
  workKeySchema,
  type DocumentKey,
  type StatelessRead,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { and, asc, desc, eq, gte, lt } from "drizzle-orm";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  type Scope,
} from "effect";
import { z } from "zod";
import { AuthorityDb, BlobStore, type CoreDb, type Sha256 } from "../ports.ts";
import { sha256Hex } from "../sha256.ts";
import { CheckpointHistory, Refused, type HistoryPoint, type Publication } from "../services.ts";
import { historyKv, historySubject } from "./schema.ts";

/** Header carrying a viewed checkpoint id; any write carrying it fails closed (`409 history.read-only`). */
export const HISTORY_READ_ONLY_HEADER = "x-pe-history-point";

/**
 * Bounded off-path queue capacity for ancillary `keep()` publications.
 * Overflow policy: drop new `keep()` items once `MAX_KEEP_QUEUE` are pending so the live read path
 * never blocks, delays, or fails.
 */
export const MAX_KEEP_QUEUE = 512;

/** Default total storage budget across stored checkpoint blobs + point metadata (256 MiB). */
export const DEFAULT_MAX_HISTORY_BYTES = 256 * 1024 * 1024;

/** Default per-document checkpoint retention cap before oldest points are pruned atomically. */
export const DEFAULT_MAX_POINTS_PER_DOCUMENT = 10_000;

export interface CheckpointHistoryLimitsConfig {
  /** Hard byte cap across retained checkpoint blobs + metadata; exceeding refuses `507 history.storage-full`. */
  readonly maxBytes: number;
  /** Maximum retained checkpoints per document; oldest points beyond this cap are pruned atomically. */
  readonly maxPointsPerDocument: number;
}

/** Configurable retention and storage bounds for `CheckpointHistory`. */
export const CheckpointHistoryLimits = Context.Reference<CheckpointHistoryLimitsConfig>(
  "pe/CheckpointHistoryLimits",
  {
    defaultValue: () => ({
      maxBytes: DEFAULT_MAX_HISTORY_BYTES,
      maxPointsPerDocument: DEFAULT_MAX_POINTS_PER_DOCUMENT,
    }),
  },
);

const NS_POINT = "history_point";
const NS_DOC_POINT = "history_doc_point";
const NS_PUBLICATION = "history_publication";
const NS_WORK = "history_work";
const NS_DOC_SEQ = "history_doc_seq";
const NS_DOC_COUNT = "history_doc_count";
const NS_BLOB_REF = "history_blob_ref";
const NS_META = "history_meta";
const META_TOTAL_BYTES_KEY = "total_bytes";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const sha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .transform((value) => value as Sha256);

const reasonSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("captured") }),
  z.object({ kind: z.literal("write"), receipt: z.string() }),
  z.object({ kind: z.literal("restore"), from: z.string() }),
]);

const storedPointSchema = z.object({
  id: z.string().min(1),
  document: documentKeySchema,
  seq: z.number().int().positive(),
  atMs: z.number().int().nonnegative(),
  reason: reasonSchema,
});

const storedPublicationRefSchema = z.object({
  read: z.string(),
  argsKey: z.string(),
  blobSha: sha256Schema,
  sizeBytes: z.number().int().nonnegative(),
});

const storedWorkRefSchema = z.object({
  key: workKeySchema,
  blobSha: sha256Schema,
  sizeBytes: z.number().int().nonnegative(),
});

const statelessReadSchema = statelessReadResponse(z.unknown());

/** Fail closed (`409 history.read-only`) whenever a write carries `x-pe-history-point`. */
export const assertNotHistoryReadOnly = (
  headers: Headers | Readonly<Record<string, string | undefined>>,
): Effect.Effect<void, Refused> => {
  const value =
    headers instanceof Headers
      ? headers.get(HISTORY_READ_ONLY_HEADER)
      : (headers[HISTORY_READ_ONLY_HEADER] ?? headers[HISTORY_READ_ONLY_HEADER.toUpperCase()]);
  if (value !== null && value !== undefined && value.length > 0) {
    return Effect.fail(
      new Refused({
        problem: "history.read-only",
        message: "History checkpoints are read-only; return to live Revit before writing",
        status: 409,
      }),
    );
  }
  return Effect.void;
};

const padIndex = (index: number): string => String(index).padStart(6, "0");

const padSeq = (seq: number): string => String(Math.max(0, Math.trunc(seq))).padStart(12, "0");

const docPointKey = (document: DocumentKey, seq: number): string => `${document}\0${padSeq(seq)}`;

const pubSlotKey = (read: string, argsKey: string): string => `${read}\0${argsKey}`;

const utf8ByteLength = (text: string): number => textEncoder.encode(text).byteLength;

const parseNonNegativeInt = (raw: string | undefined): number => {
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
};

interface BlobRefState {
  count: number;
  readonly sizeBytes: number;
}

const parseBlobRefState = (raw: string | undefined): BlobRefState | null => {
  if (!raw) return null;
  const sep = raw.indexOf(":");
  if (sep <= 0) return null;
  const count = Number.parseInt(raw.slice(0, sep), 10);
  const sizeBytes = Number.parseInt(raw.slice(sep + 1), 10);
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0
  ) {
    return null;
  }
  return { count, sizeBytes };
};

const formatBlobRefState = (state: BlobRefState): string => `${state.count}:${state.sizeBytes}`;

const parseStoredBlobRef = (
  rawJson: string,
): { readonly blobSha: Sha256; readonly sizeBytes: number } | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as { readonly blobSha?: unknown; readonly sizeBytes?: unknown };
  const sha = sha256Schema.safeParse(rec.blobSha);
  if (!sha.success || typeof rec.sizeBytes !== "number" || !Number.isSafeInteger(rec.sizeBytes)) {
    return null;
  }
  return { blobSha: sha.data, sizeBytes: Math.max(0, rec.sizeBytes) };
};

const encodeJsonBytes = (value: unknown): Uint8Array => {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError("History snapshot value is not JSON-serializable");
  return textEncoder.encode(text);
};

interface StagedPublication {
  readonly read: string;
  readonly argsKey: string;
  readonly answer: StatelessRead;
  readonly bytes: Uint8Array;
  readonly blobSha: Sha256 | null;
}

type WorkerCommand =
  | {
      readonly _tag: "keep";
      readonly document: DocumentKey;
      readonly publication: Publication;
    }
  | {
      readonly _tag: "record";
      readonly document: DocumentKey;
      readonly reason: HistoryPoint["reason"];
      readonly reply: Deferred.Deferred<HistoryPoint, Refused>;
    };

/**
 * Construct an isolated `CheckpointHistory` service over `AuthorityDb` and `BlobStore`.
 * Owns one scoped background fiber that drains off-path `keep()` writes and FIFO `record()` seals.
 */
export const makeCheckpointHistory: Effect.Effect<
  CheckpointHistory["Service"],
  never,
  AuthorityDb | BlobStore | Scope.Scope
> = Effect.gen(function* () {
  const authority = yield* AuthorityDb;
  const blobs = yield* BlobStore;
  const rawLimits = yield* CheckpointHistoryLimits;
  const maxBytes = Math.max(0, Math.trunc(rawLimits.maxBytes));
  const maxPointsPerDocument = Math.max(1, Math.trunc(rawLimits.maxPointsPerDocument));

  const queue = yield* Queue.unbounded<WorkerCommand>();
  const staged = new Map<DocumentKey, Map<string, StagedPublication>>();
  let pendingKeeps = 0;
  let closed = false;

  const processKeep = Effect.fn("CheckpointHistory.processKeep")(function* (
    document: DocumentKey,
    publication: Publication,
  ) {
    const encoded = yield* Effect.try({
      try: () => encodeJsonBytes(publication.answer),
      catch: () => undefined,
    }).pipe(Effect.option);
    if (Option.isNone(encoded)) return;
    const bytes = encoded.value;
    const stored = yield* blobs.put(bytes, false).pipe(Effect.option);
    yield* Effect.sync(() => {
      let docSlots = staged.get(document);
      if (!docSlots) {
        docSlots = new Map();
        staged.set(document, docSlots);
      }
      docSlots.set(pubSlotKey(publication.read, publication.argsKey), {
        read: publication.read,
        argsKey: publication.argsKey,
        answer: publication.answer,
        bytes,
        blobSha: Option.isSome(stored) ? stored.value.sha256 : null,
      });
    });
  });

  const sealPoint = Effect.fn("CheckpointHistory.sealPoint")(function* (
    document: DocumentKey,
    reason: HistoryPoint["reason"],
  ): Effect.fn.Return<HistoryPoint, Refused> {
    const fence = yield* authority.fence.pipe(
      Effect.mapError(
        () =>
          new Refused({
            problem: "history.unavailable",
            message: "Authority database fence could not be read",
            status: 503,
          }),
      ),
    );
    if (!fence.open) {
      return yield* new Refused({
        problem: "history.unavailable",
        message: `Authority database is fenced: ${fence.reason}`,
        status: 409,
      });
    }

    const docSlots = staged.get(document);
    const snapshotPubs = docSlots ? [...docSlots.values()] : [];

    const pubEntries = snapshotPubs.map((entry) => ({
      read: entry.read,
      argsKey: entry.argsKey,
      bytes: entry.bytes,
      blobSha: entry.blobSha ?? sha256Hex(entry.bytes),
      sizeBytes: entry.bytes.byteLength,
    }));

    // Read current document Work directly from AuthorityDb (zero Revit/home re-reads).
    const rawWorkRows = yield* authority
      .read((db) =>
        db
          .select({ scopeKey: historySubject.scopeKey, docJson: historySubject.docJson })
          .from(historySubject)
          .where(eq(historySubject.sink, "work"))
          .orderBy(asc(historySubject.scopeKey))
          .all(),
      )
      .pipe(
        Effect.mapError(
          () =>
            new Refused({
              problem: "history.unavailable",
              message: "Failed to read document Work for checkpoint",
              status: 503,
            }),
        ),
      );

    const workEntries: Array<{
      readonly key: WorkKey;
      readonly bytes: Uint8Array;
      readonly blobSha: Sha256;
      readonly sizeBytes: number;
    }> = [];
    for (const row of rawWorkRows) {
      const parsedKey = parseWorkKey(row.scopeKey);
      if (!parsedKey || parsedKey.binding !== "document" || parsedKey.target !== document) {
        continue;
      }
      const parsedDoc = yield* Effect.try({
        try: () => JSON.parse(row.docJson) as unknown,
        catch: () => undefined,
      }).pipe(Effect.option);
      if (Option.isNone(parsedDoc)) continue;
      const bytes = encodeJsonBytes(parsedDoc.value);
      workEntries.push({
        key: parsedKey,
        bytes,
        blobSha: sha256Hex(bytes),
        sizeBytes: bytes.byteLength,
      });
    }

    const atMs = yield* Clock.currentTimeMillis;
    const id = crypto.randomUUID();
    const pubRefJsons = pubEntries.map((entry) =>
      JSON.stringify({
        read: entry.read,
        argsKey: entry.argsKey,
        blobSha: entry.blobSha,
        sizeBytes: entry.sizeBytes,
      }),
    );
    const workRefJsons = workEntries.map((entry) =>
      JSON.stringify({
        key: entry.key,
        blobSha: entry.blobSha,
        sizeBytes: entry.sizeBytes,
      }),
    );
    const allBlobRefs: ReadonlyArray<{ readonly blobSha: Sha256; readonly sizeBytes: number }> = [
      ...pubEntries,
      ...workEntries,
    ];
    const refMetaBytes =
      pubRefJsons.reduce((sum, json) => sum + utf8ByteLength(json), 0) +
      workRefJsons.reduce((sum, json) => sum + utf8ByteLength(json), 0);

    const docPrefixStart = `${document}\0`;
    const docPrefixEnd = `${document}\x01`;

    // Fast read-only pre-check when no points will be pruned so rejected writes do not bloat CAS.
    const preCheck = yield* authority
      .read((db) => {
        const docCountRow = db
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(and(eq(historyKv.ns, NS_DOC_COUNT), eq(historyKv.key, document)))
          .limit(1)
          .get();
        const docCount = parseNonNegativeInt(docCountRow?.value);
        if (docCount + 1 > maxPointsPerDocument) return { reject: false as const };

        const totalRow = db
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(and(eq(historyKv.ns, NS_META), eq(historyKv.key, META_TOTAL_BYTES_KEY)))
          .limit(1)
          .get();
        const currentBytes = parseNonNegativeInt(totalRow?.value);
        const seen = new Set<string>();
        let addedBytes = refMetaBytes;
        for (const ref of allBlobRefs) {
          if (seen.has(ref.blobSha)) continue;
          seen.add(ref.blobSha);
          const existing = db
            .select({ value: historyKv.value })
            .from(historyKv)
            .where(and(eq(historyKv.ns, NS_BLOB_REF), eq(historyKv.key, ref.blobSha)))
            .limit(1)
            .get();
          const parsed = parseBlobRefState(existing?.value);
          if (!parsed || parsed.count === 0) addedBytes += ref.sizeBytes;
        }
        const neededBytes = currentBytes + addedBytes;
        return neededBytes > maxBytes
          ? { reject: true as const, currentBytes, neededBytes }
          : { reject: false as const };
      })
      .pipe(Effect.catch(() => Effect.succeed({ reject: false as const })));

    if (preCheck.reject) {
      return yield* new Refused({
        problem: "history.storage-full",
        message: `Checkpoint history byte cap exceeded (${preCheck.neededBytes} > ${maxBytes} bytes)`,
        status: 507,
      });
    }

    // Persist every kept publication and document Work blob durably in BlobStore before committing.
    for (const entry of pubEntries) {
      yield* blobs.put(entry.bytes, true).pipe(
        Effect.mapError(
          () =>
            new Refused({
              problem: "history.unavailable",
              message: "Failed to persist checkpoint publication blob",
              status: 503,
            }),
        ),
      );
    }
    for (const entry of workEntries) {
      yield* blobs.put(entry.bytes, true).pipe(
        Effect.mapError(
          () =>
            new Refused({
              problem: "history.unavailable",
              message: "Failed to persist checkpoint Work blob",
              status: 503,
            }),
        ),
      );
    }

    type CommitResult =
      | { readonly ok: true; readonly point: HistoryPoint }
      | { readonly ok: false; readonly neededBytes: number };

    const readBlobRef = (
      tx: CoreDb,
      cache: Map<string, BlobRefState>,
      sha: string,
      fallbackSizeBytes: number,
    ): BlobRefState => {
      const cached = cache.get(sha);
      if (cached) return cached;
      const row = tx
        .select({ value: historyKv.value })
        .from(historyKv)
        .where(and(eq(historyKv.ns, NS_BLOB_REF), eq(historyKv.key, sha)))
        .limit(1)
        .get();
      const state = parseBlobRefState(row?.value) ?? { count: 0, sizeBytes: fallbackSizeBytes };
      cache.set(sha, state);
      return state;
    };

    const commitResult: CommitResult = yield* authority
      .tx("history.record", (tx): CommitResult => {
        const totalRow = tx
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(and(eq(historyKv.ns, NS_META), eq(historyKv.key, META_TOTAL_BYTES_KEY)))
          .limit(1)
          .get();
        const currentTotalBytes = parseNonNegativeInt(totalRow?.value);

        const seqRow = tx
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(and(eq(historyKv.ns, NS_DOC_SEQ), eq(historyKv.key, document)))
          .limit(1)
          .get();
        const prevSeq = parseNonNegativeInt(seqRow?.value);
        const seq = prevSeq + 1;

        const docCountRow = tx
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(and(eq(historyKv.ns, NS_DOC_COUNT), eq(historyKv.key, document)))
          .limit(1)
          .get();
        const docCount = parseNonNegativeInt(docCountRow?.value);

        const point: HistoryPoint = {
          id,
          document,
          seq,
          atMs,
          reason,
        };
        const pointJson = JSON.stringify(point);

        // Identify oldest points to prune if retention exceeds `maxPointsPerDocument`.
        const excess = Math.max(0, docCount + 1 - maxPointsPerDocument);
        const evictDocRows =
          excess > 0
            ? tx
                .select({ key: historyKv.key, value: historyKv.value })
                .from(historyKv)
                .where(
                  and(
                    eq(historyKv.ns, NS_DOC_POINT),
                    gte(historyKv.key, docPrefixStart),
                    lt(historyKv.key, docPrefixEnd),
                  ),
                )
                .orderBy(asc(historyKv.key))
                .limit(excess)
                .all()
            : [];

        const blobRefs = new Map<string, BlobRefState>();
        const evictTargets: Array<{ readonly docKey: string; readonly pointId: string }> = [];
        let freedBytes = 0;

        for (const evictRow of evictDocRows) {
          let evictPointId: string | null = null;
          try {
            const parsed = storedPointSchema.safeParse(JSON.parse(evictRow.value));
            if (parsed.success) evictPointId = parsed.data.id;
          } catch {
            // Skip malformed index row; still delete it below.
          }
          if (!evictPointId) {
            evictTargets.push({ docKey: evictRow.key, pointId: "" });
            continue;
          }
          evictTargets.push({ docKey: evictRow.key, pointId: evictPointId });

          const evictPointRow = tx
            .select({ value: historyKv.value })
            .from(historyKv)
            .where(and(eq(historyKv.ns, NS_POINT), eq(historyKv.key, evictPointId)))
            .limit(1)
            .get();
          if (evictPointRow) {
            freedBytes += utf8ByteLength(evictPointRow.value);
          }

          const evictPrefixStart = `${evictPointId}:`;
          const evictPrefixEnd = `${evictPointId};`;
          for (const ns of [NS_PUBLICATION, NS_WORK] as const) {
            const childRows = tx
              .select({ value: historyKv.value })
              .from(historyKv)
              .where(
                and(
                  eq(historyKv.ns, ns),
                  gte(historyKv.key, evictPrefixStart),
                  lt(historyKv.key, evictPrefixEnd),
                ),
              )
              .all();
            for (const child of childRows) {
              freedBytes += utf8ByteLength(child.value);
              const ref = parseStoredBlobRef(child.value);
              if (ref) {
                const state = readBlobRef(tx, blobRefs, ref.blobSha, ref.sizeBytes);
                if (state.count > 0) {
                  state.count--;
                  if (state.count === 0) freedBytes += state.sizeBytes;
                }
              }
            }
          }
        }

        // Compute exact bytes added by the new checkpoint (metadata + newly referenced unique blobs).
        let addedBytes = utf8ByteLength(pointJson) + refMetaBytes;
        for (const ref of allBlobRefs) {
          const state = readBlobRef(tx, blobRefs, ref.blobSha, ref.sizeBytes);
          if (state.count === 0) addedBytes += ref.sizeBytes;
          state.count++;
        }

        const nextTotalBytes = Math.max(0, currentTotalBytes - freedBytes + addedBytes);
        if (nextTotalBytes > maxBytes) {
          // Atomic byte-cap stop: zero rows written, sequence unchanged, existing points intact.
          return { ok: false, neededBytes: nextTotalBytes };
        }

        // Commit pruning + new checkpoint atomically in one transaction.
        for (const target of evictTargets) {
          tx.delete(historyKv)
            .where(and(eq(historyKv.ns, NS_DOC_POINT), eq(historyKv.key, target.docKey)))
            .returning({ key: historyKv.key })
            .all();
          if (target.pointId.length > 0) {
            const evictPrefixStart = `${target.pointId}:`;
            const evictPrefixEnd = `${target.pointId};`;
            tx.delete(historyKv)
              .where(and(eq(historyKv.ns, NS_POINT), eq(historyKv.key, target.pointId)))
              .returning({ key: historyKv.key })
              .all();
            tx.delete(historyKv)
              .where(
                and(
                  eq(historyKv.ns, NS_PUBLICATION),
                  gte(historyKv.key, evictPrefixStart),
                  lt(historyKv.key, evictPrefixEnd),
                ),
              )
              .returning({ key: historyKv.key })
              .all();
            tx.delete(historyKv)
              .where(
                and(
                  eq(historyKv.ns, NS_WORK),
                  gte(historyKv.key, evictPrefixStart),
                  lt(historyKv.key, evictPrefixEnd),
                ),
              )
              .returning({ key: historyKv.key })
              .all();
          }
        }

        tx.insert(historyKv)
          .values({ ns: NS_DOC_SEQ, key: document, value: String(seq) })
          .onConflictDoUpdate({
            target: [historyKv.ns, historyKv.key],
            set: { value: String(seq) },
          })
          .returning({ key: historyKv.key })
          .all();

        const nextDocCount = Math.max(1, docCount + 1 - evictTargets.length);
        tx.insert(historyKv)
          .values({ ns: NS_DOC_COUNT, key: document, value: String(nextDocCount) })
          .onConflictDoUpdate({
            target: [historyKv.ns, historyKv.key],
            set: { value: String(nextDocCount) },
          })
          .returning({ key: historyKv.key })
          .all();

        tx.insert(historyKv)
          .values({ ns: NS_POINT, key: id, value: pointJson })
          .returning({ key: historyKv.key })
          .all();

        tx.insert(historyKv)
          .values({ ns: NS_DOC_POINT, key: docPointKey(document, seq), value: pointJson })
          .returning({ key: historyKv.key })
          .all();

        for (let i = 0; i < pubRefJsons.length; i++) {
          tx.insert(historyKv)
            .values({
              ns: NS_PUBLICATION,
              key: `${id}:${padIndex(i)}`,
              value: pubRefJsons[i]!,
            })
            .returning({ key: historyKv.key })
            .all();
        }

        for (let i = 0; i < workRefJsons.length; i++) {
          tx.insert(historyKv)
            .values({
              ns: NS_WORK,
              key: `${id}:${padIndex(i)}`,
              value: workRefJsons[i]!,
            })
            .returning({ key: historyKv.key })
            .all();
        }

        for (const [sha, state] of blobRefs) {
          if (state.count <= 0) {
            tx.delete(historyKv)
              .where(and(eq(historyKv.ns, NS_BLOB_REF), eq(historyKv.key, sha)))
              .returning({ key: historyKv.key })
              .all();
          } else {
            tx.insert(historyKv)
              .values({ ns: NS_BLOB_REF, key: sha, value: formatBlobRefState(state) })
              .onConflictDoUpdate({
                target: [historyKv.ns, historyKv.key],
                set: { value: formatBlobRefState(state) },
              })
              .returning({ key: historyKv.key })
              .all();
          }
        }

        tx.insert(historyKv)
          .values({ ns: NS_META, key: META_TOTAL_BYTES_KEY, value: String(nextTotalBytes) })
          .onConflictDoUpdate({
            target: [historyKv.ns, historyKv.key],
            set: { value: String(nextTotalBytes) },
          })
          .returning({ key: historyKv.key })
          .all();

        return { ok: true, point };
      })
      .pipe(
        Effect.mapError(
          () =>
            new Refused({
              problem: "history.unavailable",
              message: "Failed to commit checkpoint point",
              status: 503,
            }),
        ),
      );

    if (!commitResult.ok) {
      return yield* new Refused({
        problem: "history.storage-full",
        message: `Checkpoint history byte cap exceeded (${commitResult.neededBytes} > ${maxBytes} bytes)`,
        status: 507,
      });
    }
    return commitResult.point;
  });

  // Single scoped worker fiber preserves strict FIFO ordering between `keep` and `record`.
  // Uses `Effect.exit` (not `Effect.ignore`) so defects in ancillary `keep` work never kill the
  // worker fiber or strand subsequent `record()` waiters; interruption still terminates cleanly.
  const worker = Effect.forever(
    Effect.gen(function* () {
      const cmd = yield* Queue.take(queue);
      if (cmd._tag === "keep") {
        yield* Effect.sync(() => {
          pendingKeeps = Math.max(0, pendingKeeps - 1);
        });
        const keepExit = yield* Effect.exit(processKeep(cmd.document, cmd.publication));
        if (Exit.isFailure(keepExit) && Cause.hasInterrupts(keepExit.cause)) {
          return yield* keepExit;
        }
      } else {
        const exit = yield* Effect.exit(sealPoint(cmd.document, cmd.reason));
        yield* Deferred.done(cmd.reply, exit);
        if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) {
          return yield* exit;
        }
      }
    }),
  );

  yield* Effect.forkScoped(worker);

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      const closedExit = Exit.fail(
        new Refused({
          problem: "history.unavailable",
          message: "CheckpointHistory closed before sealing checkpoint",
          status: 503,
        }),
      );
      for (;;) {
        const taken = Queue.takeUnsafe(queue);
        if (!taken || Exit.isFailure(taken)) break;
        if (taken.value._tag === "record") {
          yield* Deferred.done(taken.value.reply, closedExit);
        }
      }
    }),
  );

  const keep = Effect.fn("CheckpointHistory.keep")(function* (
    document: DocumentKey,
    publication: Publication,
  ): Effect.fn.Return<void> {
    yield* Effect.sync(() => {
      if (closed || pendingKeeps >= MAX_KEEP_QUEUE) return;
      pendingKeeps++;
      Queue.offerUnsafe(queue, { _tag: "keep", document, publication });
    });
  });

  const record = Effect.fn("CheckpointHistory.record")(function* (
    document: DocumentKey,
    reason: HistoryPoint["reason"],
  ): Effect.fn.Return<HistoryPoint, Refused> {
    if (closed) {
      return yield* new Refused({
        problem: "history.unavailable",
        message: "CheckpointHistory is closed",
        status: 503,
      });
    }
    const reply = yield* Deferred.make<HistoryPoint, Refused>();
    yield* Effect.sync(() => {
      Queue.offerUnsafe(queue, { _tag: "record", document, reason, reply });
    });
    return yield* Deferred.await(reply);
  });

  const list = Effect.fn("CheckpointHistory.list")(function* (
    document: DocumentKey,
  ): Effect.fn.Return<ReadonlyArray<HistoryPoint>> {
    const docPrefixStart = `${document}\0`;
    const docPrefixEnd = `${document}\x01`;
    const rows = yield* authority
      .read((db) =>
        db
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(
            and(
              eq(historyKv.ns, NS_DOC_POINT),
              gte(historyKv.key, docPrefixStart),
              lt(historyKv.key, docPrefixEnd),
            ),
          )
          .orderBy(desc(historyKv.key))
          .limit(maxPointsPerDocument)
          .all(),
      )
      .pipe(Effect.catch(() => Effect.succeed([] as const)));
    const points: HistoryPoint[] = [];
    for (const row of rows) {
      let raw: unknown;
      try {
        raw = JSON.parse(row.value);
      } catch {
        continue;
      }
      const parsed = storedPointSchema.safeParse(raw);
      if (parsed.success && parsed.data.document === document) {
        points.push(parsed.data);
      }
    }
    return points;
  });

  const at = Effect.fn("CheckpointHistory.at")(function* (pointId: string): Effect.fn.Return<
    Option.Option<{
      readonly point: HistoryPoint;
      readonly publications: ReadonlyArray<Publication>;
      readonly work: ReadonlyArray<{ readonly key: WorkKey; readonly doc: unknown }>;
    }>
  > {
    const prefixStart = `${pointId}:`;
    const prefixEnd = `${pointId};`;
    const snapshot = yield* authority
      .read((db) => {
        const pointRow = db
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(and(eq(historyKv.ns, NS_POINT), eq(historyKv.key, pointId)))
          .limit(1)
          .get();
        if (!pointRow) return null;
        const pubRows = db
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(
            and(
              eq(historyKv.ns, NS_PUBLICATION),
              gte(historyKv.key, prefixStart),
              lt(historyKv.key, prefixEnd),
            ),
          )
          .orderBy(asc(historyKv.key))
          .all();
        const workRows = db
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(
            and(
              eq(historyKv.ns, NS_WORK),
              gte(historyKv.key, prefixStart),
              lt(historyKv.key, prefixEnd),
            ),
          )
          .orderBy(asc(historyKv.key))
          .all();
        return { pointRow, pubRows, workRows };
      })
      .pipe(Effect.catch(() => Effect.succeed(null)));

    if (!snapshot) return Option.none();

    let rawPoint: unknown;
    try {
      rawPoint = JSON.parse(snapshot.pointRow.value);
    } catch {
      return Option.none();
    }
    const parsedPoint = storedPointSchema.safeParse(rawPoint);
    if (!parsedPoint.success) return Option.none();

    const publications: Publication[] = [];
    for (const row of snapshot.pubRows) {
      let rawRef: unknown;
      try {
        rawRef = JSON.parse(row.value);
      } catch {
        return Option.none();
      }
      const parsedRef = storedPublicationRefSchema.safeParse(rawRef);
      if (!parsedRef.success) return Option.none();

      const bytesOpt = yield* blobs
        .get(parsedRef.data.blobSha)
        .pipe(Effect.catch(() => Effect.succeed(Option.none<Uint8Array>())));
      if (Option.isNone(bytesOpt)) return Option.none();

      let rawAnswer: unknown;
      try {
        rawAnswer = JSON.parse(textDecoder.decode(bytesOpt.value));
      } catch {
        return Option.none();
      }
      const parsedAnswer = statelessReadSchema.safeParse(rawAnswer);
      if (!parsedAnswer.success) return Option.none();

      publications.push({
        read: parsedRef.data.read,
        argsKey: parsedRef.data.argsKey,
        answer: parsedAnswer.data,
      });
    }

    const work: Array<{ readonly key: WorkKey; readonly doc: unknown }> = [];
    for (const row of snapshot.workRows) {
      let rawRef: unknown;
      try {
        rawRef = JSON.parse(row.value);
      } catch {
        return Option.none();
      }
      const parsedRef = storedWorkRefSchema.safeParse(rawRef);
      if (!parsedRef.success) return Option.none();

      const bytesOpt = yield* blobs
        .get(parsedRef.data.blobSha)
        .pipe(Effect.catch(() => Effect.succeed(Option.none<Uint8Array>())));
      if (Option.isNone(bytesOpt)) return Option.none();

      let doc: unknown;
      try {
        doc = JSON.parse(textDecoder.decode(bytesOpt.value));
      } catch {
        return Option.none();
      }
      work.push({ key: parsedRef.data.key, doc });
    }

    return Option.some({
      point: parsedPoint.data,
      publications,
      work,
    });
  });

  return CheckpointHistory.of({
    keep,
    record,
    list,
    at,
  });
});

/** Scoped `CheckpointHistory` Layer over `AuthorityDb` and `BlobStore`. */
export const checkpointHistoryLayer: Layer.Layer<
  CheckpointHistory,
  never,
  AuthorityDb | BlobStore
> = Layer.effect(CheckpointHistory, makeCheckpointHistory);

/** Build a `CheckpointHistory` Layer with explicit retention / byte-cap overrides. */
export const checkpointHistoryLayerWith = (
  options: Partial<CheckpointHistoryLimitsConfig>,
): Layer.Layer<CheckpointHistory, never, AuthorityDb | BlobStore> =>
  checkpointHistoryLayer.pipe(
    Layer.provide(
      Layer.succeed(CheckpointHistoryLimits, {
        maxBytes: options.maxBytes ?? DEFAULT_MAX_HISTORY_BYTES,
        maxPointsPerDocument: options.maxPointsPerDocument ?? DEFAULT_MAX_POINTS_PER_DOCUMENT,
      }),
    ),
  );
