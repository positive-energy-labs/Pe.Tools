import {
  documentKeySchema,
  parseWorkKey,
  statelessReadResponse,
  workKeySchema,
  type DocumentKey,
  type StatelessRead,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { and, asc, eq, gte, lt } from "drizzle-orm";
import { Clock, Deferred, Effect, Exit, Layer, Option, Queue, type Scope } from "effect";
import { z } from "zod";
import { AuthorityDb, BlobStore, type Sha256 } from "../ports.ts";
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

const NS_POINT = "history_point";
const NS_PUBLICATION = "history_publication";
const NS_WORK = "history_work";
const NS_DOC_SEQ = "history_doc_seq";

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

const pubSlotKey = (read: string, argsKey: string): string => `${read}\0${argsKey}`;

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

    // Persist every kept publication durably in BlobStore before committing the point row.
    const pubRows: Array<{
      readonly read: string;
      readonly argsKey: string;
      readonly blobSha: Sha256;
      readonly sizeBytes: number;
    }> = [];
    for (const entry of snapshotPubs) {
      const ref = yield* blobs.put(entry.bytes, true).pipe(
        Effect.mapError(
          () =>
            new Refused({
              problem: "history.unavailable",
              message: "Failed to persist checkpoint publication blob",
              status: 503,
            }),
        ),
      );
      pubRows.push({
        read: entry.read,
        argsKey: entry.argsKey,
        blobSha: ref.sha256,
        sizeBytes: ref.sizeBytes,
      });
    }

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

    const workRows: Array<{
      readonly key: WorkKey;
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
      const ref = yield* blobs.put(bytes, true).pipe(
        Effect.mapError(
          () =>
            new Refused({
              problem: "history.unavailable",
              message: "Failed to persist checkpoint Work blob",
              status: 503,
            }),
        ),
      );
      workRows.push({
        key: parsedKey,
        blobSha: ref.sha256,
        sizeBytes: ref.sizeBytes,
      });
    }

    const atMs = yield* Clock.currentTimeMillis;
    const id = crypto.randomUUID();

    return yield* authority
      .tx("history.record", (tx) => {
        const seqRow = tx
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(and(eq(historyKv.ns, NS_DOC_SEQ), eq(historyKv.key, document)))
          .limit(1)
          .get();
        const prevSeq = seqRow ? Number.parseInt(seqRow.value, 10) : 0;
        const seq = Number.isSafeInteger(prevSeq) && prevSeq >= 0 ? prevSeq + 1 : 1;

        tx.insert(historyKv)
          .values({ ns: NS_DOC_SEQ, key: document, value: String(seq) })
          .onConflictDoUpdate({
            target: [historyKv.ns, historyKv.key],
            set: { value: String(seq) },
          })
          .returning({ key: historyKv.key })
          .all();

        const point: HistoryPoint = {
          id,
          document,
          seq,
          atMs,
          reason,
        };

        tx.insert(historyKv)
          .values({ ns: NS_POINT, key: id, value: JSON.stringify(point) })
          .returning({ key: historyKv.key })
          .all();

        for (let i = 0; i < pubRows.length; i++) {
          tx.insert(historyKv)
            .values({
              ns: NS_PUBLICATION,
              key: `${id}:${padIndex(i)}`,
              value: JSON.stringify(pubRows[i]),
            })
            .returning({ key: historyKv.key })
            .all();
        }

        for (let i = 0; i < workRows.length; i++) {
          tx.insert(historyKv)
            .values({
              ns: NS_WORK,
              key: `${id}:${padIndex(i)}`,
              value: JSON.stringify(workRows[i]),
            })
            .returning({ key: historyKv.key })
            .all();
        }

        return point;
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
  });

  // Single scoped worker fiber preserves strict FIFO ordering between `keep` and `record`.
  const worker = Effect.forever(
    Effect.gen(function* () {
      const cmd = yield* Queue.take(queue);
      if (cmd._tag === "keep") {
        yield* Effect.sync(() => {
          pendingKeeps = Math.max(0, pendingKeeps - 1);
        });
        yield* processKeep(cmd.document, cmd.publication).pipe(Effect.ignore);
      } else {
        const exit = yield* Effect.exit(sealPoint(cmd.document, cmd.reason));
        yield* Deferred.done(cmd.reply, exit);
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
    const rows = yield* authority
      .read((db) =>
        db
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(eq(historyKv.ns, NS_POINT))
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
    points.sort((a, b) => b.seq - a.seq);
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
