import {
  documentKeySchema,
  parseWorkKey,
  statelessReadResponse,
  workKeySchema,
  type DocumentKey,
  type StatelessRead,
} from "@pe/host-contracts/agent";
import {
  consumedInputsSchema,
  type ConsumedInputs,
  type WorkInputRef,
} from "../selection/schema.ts";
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
import {
  CheckpointHistory,
  Refused,
  WorkRoutes,
  type CapturedWork,
  type HistoryPoint,
  type PointGap,
  type Publication,
} from "../services.ts";
import { documentWorks } from "../journal/work-rows.ts";
import { workContentBytes } from "../selection/inputs.ts";
import { SpaceObservations } from "../space/observations.ts";
import {
  answerKey,
  documentRows,
  NS_ANSWER,
  padSeq,
  sizeOf,
  slotKey,
  prunable,
  standingAt,
  withdrawals,
} from "./answer-timeline.ts";
import { historyKv } from "./schema.ts";

/**
 * Bounded off-path queue capacity for ancillary `keep()` publications.
 * Overflow policy: drop new `keep()` items once `MAX_KEEP_QUEUE` are pending so the live read path
 * never blocks, delays, or fails; the document's next point then withdraws every older answer, since
 * it cannot know which questions the dropped asks named.
 */
export const MAX_KEEP_QUEUE = 512;

/** Questions one document may ask between points before its next point withdraws every older answer. */
const MAX_ASKED_SLOTS = 4096;

/** The share of `maxBytes` one document's kept-but-unsealed answers may hold (r-host-keep-unbounded). */
const STAGED_BUDGET_DIVISOR = 4;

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
const NS_WORK = "history_work";
/** Per document: why its last seal was refused. Cleared by its next sealed point; one small row. */
const NS_STOPPED = "history_stopped";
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
  /** Space membership watermark: the observation store's `committedThrough` at seal. */
  observedThrough: z.number().int().nonnegative(),
});

const storedPublicationRefSchema = z.object({
  read: z.string(),
  argsKey: z.string(),
  blobSha: sha256Schema,
  sizeBytes: z.number().int().nonnegative(),
  inputs: consumedInputsSchema,
});

const storedWorkRefSchema = z.object({
  key: workKeySchema,
  revision: z.number().int().nonnegative(),
  blobSha: sha256Schema,
  sizeBytes: z.number().int().nonnegative(),
});

const statelessReadSchema = statelessReadResponse(z.unknown());

const padIndex = (index: number): string => String(index).padStart(6, "0");

const docPointKey = (document: DocumentKey, seq: number): string => `${document}\0${padSeq(seq)}`;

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

const storedBlobRefSchema = z.object({
  blobSha: sha256Schema,
  sizeBytes: z.number().int().nonnegative(),
  inputs: consumedInputsSchema.optional(),
});

/**
 * Every blob one child row pins: its own, plus a publication's consumed Work. Pruning releases
 * exactly these, so consumed and captured Work live as long as a point names them.
 */
const parseStoredBlobRefs = (
  rawJson: string,
): ReadonlyArray<{ readonly blobSha: Sha256; readonly sizeBytes: number }> => {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const parsed = storedBlobRefSchema.safeParse(raw);
  if (!parsed.success) return [];
  return [
    { blobSha: parsed.data.blobSha, sizeBytes: parsed.data.sizeBytes },
    ...(parsed.data.inputs?.work ?? []).map((w) => ({
      blobSha: w.sha256 as Sha256,
      sizeBytes: w.sizeBytes,
    })),
  ];
};

/** History's running byte total, read and written inside the caller's transaction. */
const totalBytesOf = (tx: CoreDb) =>
  parseNonNegativeInt(
    tx
      .select({ value: historyKv.value })
      .from(historyKv)
      .where(and(eq(historyKv.ns, NS_META), eq(historyKv.key, META_TOTAL_BYTES_KEY)))
      .get()?.value,
  );
const writeTotalBytes = (tx: CoreDb, total: number) => {
  const value = String(Math.max(0, total));
  tx.insert(historyKv)
    .values({ ns: NS_META, key: META_TOTAL_BYTES_KEY, value })
    .onConflictDoUpdate({ target: [historyKv.ns, historyKv.key], set: { value } })
    .returning({ key: historyKv.key })
    .all();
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
  readonly inputs: ConsumedInputs;
  readonly bytes: Uint8Array;
  readonly blobSha: Sha256 | null;
  /** Consumed Work bytes, persisted durably by the seal before any row names them. */
  readonly retained: ReadonlyArray<Uint8Array>;
}

type WorkerCommand =
  | {
      readonly _tag: "keep";
      readonly document: DocumentKey;
      readonly publication: Publication;
      readonly retained: ReadonlyArray<Uint8Array>;
    }
  | { readonly _tag: "dropped"; readonly document: DocumentKey }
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
  AuthorityDb | BlobStore | WorkRoutes | SpaceObservations | Scope.Scope
> = Effect.gen(function* () {
  const authority = yield* AuthorityDb;
  const workRoutes = yield* WorkRoutes;
  const observations = yield* SpaceObservations;
  const blobs = yield* BlobStore;
  const rawLimits = yield* CheckpointHistoryLimits;
  const maxBytes = Math.max(0, Math.trunc(rawLimits.maxBytes));
  const maxPointsPerDocument = Math.max(1, Math.trunc(rawLimits.maxPointsPerDocument));

  const queue = yield* Queue.unbounded<WorkerCommand>();
  /**
   * Answers kept since the document's last point, one slot per (read, args). A seal writes them to
   * the document's answer timeline (`answer-timeline.ts`) and takes them. Bounded per document: no
   * run of kept answers can push one seal past `maxBytes`; one let go is simply not sealed.
   */
  const staged = new Map<DocumentKey, Map<string, StagedPublication>>();
  const stagedBudget = Math.floor(maxBytes / STAGED_BUDGET_DIVISOR);
  /**
   * Questions asked since the document's last point, kept or let go: its seal ends each one's older
   * answer in the same transaction (r2-history-staged-evict-resurrects), so no failed or dropped
   * write between the ask and the point can leave that answer standing. `"every"` once too many
   * were asked, or an ask was dropped, to name them.
   */
  const asked = new Map<DocumentKey, Set<string> | "every">();
  /** Documents with a `dropped` marker queued; one per document bounds the queue. */
  const droppedQueued = new Set<DocumentKey>();
  let pendingKeeps = 0;
  let closed = false;

  const processKeep = Effect.fn("CheckpointHistory.processKeep")(function* (
    document: DocumentKey,
    publication: Publication,
    retained: ReadonlyArray<Uint8Array>,
  ) {
    yield* Effect.sync(() => {
      const slots = asked.get(document) ?? new Set<string>();
      if (slots !== "every") slots.add(slotKey(publication.read, publication.argsKey));
      asked.set(document, slots !== "every" && slots.size > MAX_ASKED_SLOTS ? "every" : slots);
    });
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
      const slot = slotKey(publication.read, publication.argsKey);
      // Re-keeping a slot moves it to the newest end; the oldest keeps leave first once the
      // document's staged bytes pass the budget, and an answer larger than it is never kept.
      docSlots.delete(slot);
      if (bytes.byteLength > stagedBudget) return;
      let total = bytes.byteLength;
      for (const entry of docSlots.values()) total += entry.bytes.byteLength;
      for (const [key, entry] of docSlots) {
        if (total <= stagedBudget) break;
        total -= entry.bytes.byteLength;
        docSlots.delete(key);
      }
      docSlots.set(slot, {
        read: publication.read,
        argsKey: publication.argsKey,
        answer: publication.answer,
        inputs: publication.inputs,
        bytes,
        blobSha: Option.isSome(stored) ? stored.value.sha256 : null,
        retained,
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
    const askedSlots = asked.get(document) ?? new Set<string>();
    const sealing = new Set(snapshotPubs.map((entry) => slotKey(entry.read, entry.argsKey)));

    const pubEntries = snapshotPubs.map((entry) => ({
      read: entry.read,
      argsKey: entry.argsKey,
      inputs: entry.inputs,
      bytes: entry.bytes,
      blobSha: entry.blobSha ?? sha256Hex(entry.bytes),
      sizeBytes: entry.bytes.byteLength,
    }));
    // Consumed Work bytes by digest; each digest's bytes are hashed again, never trusted.
    const consumedBytes = new Map<string, Uint8Array>();
    for (const entry of snapshotPubs)
      for (const bytes of entry.retained) consumedBytes.set(sha256Hex(bytes), bytes);
    const consumedRefs = pubEntries.flatMap((entry) =>
      entry.inputs.work.map((w) => ({ blobSha: w.sha256 as Sha256, sizeBytes: w.sizeBytes })),
    );
    const unbacked = consumedRefs.find((ref) => !consumedBytes.has(ref.blobSha));
    if (unbacked)
      return yield* new Refused({
        problem: "history.unavailable",
        message: `Consumed Work ${unbacked.blobSha} has no retained bytes`,
        status: 503,
      });

    // Membership is one watermark, O(1) per point: the document's observed captures committed
    // before this seal. The resolver applies it (document, observed origin, `commitSeq`).
    const observedThrough = yield* observations.committedThrough.pipe(
      Effect.mapError(
        () =>
          new Refused({
            problem: "history.unavailable",
            message: "Failed to read the Space evidence watermark for checkpoint",
            status: 503,
          }),
      ),
    );

    // Read current document Work from AuthorityDb (zero Revit/home re-reads), through its owner.
    const currentWork = yield* authority
      .read((db) => documentWorks(db, document, workRoutes, parseWorkKey))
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
    // The blob is the bare document; its revision rides in the ref beside it.
    const workEntries = currentWork.map(({ key, revision, doc }) => {
      const bytes = workContentBytes(doc);
      return { key, revision, bytes, blobSha: sha256Hex(bytes), sizeBytes: bytes.byteLength };
    });

    const atMs = yield* Clock.currentTimeMillis;
    const id = crypto.randomUUID();
    const pubRefJsons = pubEntries.map((entry) =>
      JSON.stringify({
        read: entry.read,
        argsKey: entry.argsKey,
        blobSha: entry.blobSha,
        sizeBytes: entry.sizeBytes,
        inputs: entry.inputs,
      }),
    );
    const workRefJsons = workEntries.map((entry) =>
      JSON.stringify({
        key: entry.key,
        revision: entry.revision,
        blobSha: entry.blobSha,
        sizeBytes: entry.sizeBytes,
      }),
    );
    const allBlobRefs: ReadonlyArray<{ readonly blobSha: Sha256; readonly sizeBytes: number }> = [
      ...pubEntries,
      ...consumedRefs,
      ...workEntries,
    ];
    const refMetaBytes = [...pubRefJsons, ...workRefJsons].reduce(
      (sum, json) => sum + utf8ByteLength(json),
      0,
    );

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
    for (const bytes of [...workEntries.map((entry) => entry.bytes), ...consumedBytes.values()]) {
      yield* blobs.put(bytes, true).pipe(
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
        const currentTotalBytes = totalBytesOf(tx);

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
        const pointJson = JSON.stringify({ ...point, observedThrough });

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
        /** Drop one row's hold on each blob it names; a blob no row holds frees its bytes. */
        const release = (rowValue: string) => {
          for (const ref of parseStoredBlobRefs(rowValue)) {
            const state = readBlobRef(tx, blobRefs, ref.blobSha, ref.sizeBytes);
            if (state.count > 0 && --state.count === 0) freedBytes += state.sizeBytes;
          }
        };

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
          for (const ns of [NS_WORK] as const) {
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
              release(child.value);
            }
          }
        }

        // Answers belong to the document's timeline, not to a point: this point writes the answers it
        // seals and withdraws the older answer of every other question asked since the last point;
        // pruning takes only the rows no retained point can show (r2-history-prune-drops-inherited).
        const firstRetained = tx
          .select({ key: historyKv.key })
          .from(historyKv)
          .where(
            and(
              eq(historyKv.ns, NS_DOC_POINT),
              gte(historyKv.key, docPrefixStart),
              lt(historyKv.key, docPrefixEnd),
            ),
          )
          .orderBy(asc(historyKv.key))
          .limit(1)
          .offset(evictDocRows.length)
          .get();
        const oldest = firstRetained
          ? Number.parseInt(firstRetained.key.slice(docPrefixStart.length), 10)
          : seq;
        const answerRows =
          evictTargets.length > 0 ||
          askedSlots === "every" ||
          [...askedSlots].some((slot) => !sealing.has(slot))
            ? documentRows(tx, document)
            : [];
        const withdrawn = withdrawals(answerRows, askedSlots, seq, sealing);
        const deadAnswers =
          evictTargets.length > 0
            ? prunable(
                answerRows,
                oldest,
                seq,
                new Set([...sealing, ...withdrawn.map((row) => row.slot)]),
              )
            : [];
        for (const dead of deadAnswers) {
          freedBytes += sizeOf(dead.value);
          release(dead.value);
        }

        // Compute exact bytes added by the new checkpoint (metadata + newly referenced unique blobs).
        let addedBytes =
          utf8ByteLength(pointJson) +
          refMetaBytes +
          withdrawn.reduce((sum, row) => sum + sizeOf(row.value), 0);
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
            for (const ns of [NS_WORK] as const)
              tx.delete(historyKv)
                .where(
                  and(
                    eq(historyKv.ns, ns),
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

        for (const dead of deadAnswers)
          tx.delete(historyKv)
            .where(and(eq(historyKv.ns, NS_ANSWER), eq(historyKv.key, dead.key)))
            .returning({ key: historyKv.key })
            .all();
        for (let i = 0; i < pubRefJsons.length; i++) {
          const entry = pubEntries[i]!;
          const value = pubRefJsons[i]!;
          tx.insert(historyKv)
            .values({
              ns: NS_ANSWER,
              key: answerKey(document, entry.read, entry.argsKey, seq),
              value,
            })
            .returning({ key: historyKv.key })
            .all();
        }
        for (const row of withdrawn)
          tx.insert(historyKv)
            .values({ ns: NS_ANSWER, key: row.key, value: row.value })
            .returning({ key: historyKv.key })
            .all();

        for (let i = 0; i < workRefJsons.length; i++)
          tx.insert(historyKv)
            .values({ ns: NS_WORK, key: `${id}:${padIndex(i)}`, value: workRefJsons[i]! })
            .returning({ key: historyKv.key })
            .all();

        tx.delete(historyKv)
          .where(and(eq(historyKv.ns, NS_STOPPED), eq(historyKv.key, document)))
          .returning({ key: historyKv.key })
          .all();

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

        writeTotalBytes(tx, nextTotalBytes);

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
    // The point now holds them; the next point inherits them through `at` rather than storing them again.
    yield* Effect.sync(() => {
      staged.delete(document);
      asked.delete(document);
    });
    return commitResult.point;
  });

  /**
   * A refused seal is durable History state, never only the caller's: a fire-and-forget caller (the
   * journal after a write) must not make History stop silently. `stopped` serves it until the
   * document's next sealed point clears it. Interruption is not a refusal.
   */
  const noteStopped = (document: DocumentKey, cause: Cause.Cause<Refused>) => {
    if (Cause.hasInterrupts(cause)) return Effect.void;
    const refusal = Cause.findErrorOption(cause);
    const why = Option.isSome(refusal)
      ? `${refusal.value.problem}: ${refusal.value.message}`
      : "history.unavailable: the checkpoint could not be sealed";
    return Effect.logError(`history: ${document} stopped checkpointing`, cause).pipe(
      Effect.andThen(
        authority.tx("history.stopped", (tx) =>
          tx
            .insert(historyKv)
            .values({ ns: NS_STOPPED, key: document, value: why })
            .onConflictDoUpdate({ target: [historyKv.ns, historyKv.key], set: { value: why } })
            .returning({ key: historyKv.key })
            .all(),
        ),
      ),
      Effect.catchCause((failed) =>
        Effect.logError(`history: ${document} stop could not be persisted`, failed),
      ),
    );
  };

  // Single scoped worker fiber preserves strict FIFO ordering between `keep` and `record`.
  // Uses `Effect.exit` (not `Effect.ignore`) so defects in ancillary `keep` work never kill the
  // worker fiber or strand subsequent `record()` waiters; interruption still terminates cleanly.
  const worker = Effect.forever(
    Effect.gen(function* () {
      const cmd = yield* Queue.take(queue);
      if (cmd._tag === "dropped") {
        yield* Effect.sync(() => {
          droppedQueued.delete(cmd.document);
          asked.set(cmd.document, "every");
        });
      } else if (cmd._tag === "keep") {
        yield* Effect.sync(() => {
          pendingKeeps = Math.max(0, pendingKeeps - 1);
        });
        const keepExit = yield* Effect.exit(
          processKeep(cmd.document, cmd.publication, cmd.retained),
        );
        if (Exit.isFailure(keepExit) && Cause.hasInterrupts(keepExit.cause)) {
          return yield* keepExit;
        }
      } else {
        const exit = yield* Effect.exit(
          sealPoint(cmd.document, cmd.reason).pipe(
            Effect.tapCause((cause) => noteStopped(cmd.document, cause)),
          ),
        );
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
    retained: ReadonlyArray<Uint8Array>,
  ): Effect.fn.Return<void> {
    yield* Effect.sync(() => {
      if (closed) return;
      if (pendingKeeps >= MAX_KEEP_QUEUE) {
        if (droppedQueued.has(document)) return;
        droppedQueued.add(document);
        Queue.offerUnsafe(queue, { _tag: "dropped", document });
        return;
      }
      pendingKeeps++;
      Queue.offerUnsafe(queue, { _tag: "keep", document, publication, retained });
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
        const { observedThrough: _, ...point } = parsed.data;
        points.push(point);
      }
    }
    return points;
  });

  /** One retained blob, verified by the store's own digest check; a miss or mismatch is a gap. */
  const verifiedBlob = (sha: Sha256) =>
    blobs.get(sha).pipe(
      Effect.map((found) =>
        Option.isSome(found)
          ? ({ kind: "verified", bytes: found.value } as const)
          : ({ kind: "missing" } as const),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          error.code === "corrupt"
            ? ({ kind: "corrupt" } as const)
            : ({ kind: "missing" } as const),
        ),
      ),
    );
  const parseJson = (text: string): Option.Option<unknown> => {
    try {
      return Option.some(JSON.parse(text) as unknown);
    } catch {
      return Option.none();
    }
  };
  const decodeJson = (bytes: Uint8Array) => parseJson(textDecoder.decode(bytes));
  const childRows = (db: CoreDb, ns: string, pointId: string) =>
    db
      .select({ value: historyKv.value })
      .from(historyKv)
      .where(
        and(
          eq(historyKv.ns, ns),
          gte(historyKv.key, `${pointId}:`),
          lt(historyKv.key, `${pointId};`),
        ),
      )
      .orderBy(asc(historyKv.key))
      .all()
      .map((row) => parseJson(row.value));

  /** The whole point: each unreadable input is a scoped gap beside every input that still reads. */
  const at = Effect.fn("CheckpointHistory.at")(function* (pointId: string) {
    const snapshot = yield* authority
      .read((db) => {
        const pointRow = db
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(and(eq(historyKv.ns, NS_POINT), eq(historyKv.key, pointId)))
          .limit(1)
          .get();
        if (!pointRow) return null;
        const point = parseJson(pointRow.value);
        const own = storedPointSchema.safeParse(Option.getOrUndefined(point));
        // The answers standing at this point: each question's newest row at or before its seq.
        const answers = own.success
          ? standingAt(documentRows(db, own.data.document), own.data.seq).map((row) =>
              parseJson(row.value),
            )
          : [];
        return {
          point,
          pubs: answers,
          work: childRows(db, NS_WORK, pointId),
        };
      })
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!snapshot || Option.isNone(snapshot.point)) return Option.none();
    const point = storedPointSchema.safeParse(snapshot.point.value);
    if (!point.success) return Option.none();

    const gaps: PointGap[] = [];
    const publications: Publication[] = [];
    // One row per question stands; an unreadable one is that answer's gap, never a fall back to an
    // older answer.
    for (const raw of snapshot.pubs) {
      const ref = storedPublicationRefSchema.safeParse(Option.getOrUndefined(raw));
      if (!ref.success) {
        gaps.push({ role: "publication", reason: "corrupt", subject: "*" });
        continue;
      }
      const blob = yield* verifiedBlob(ref.data.blobSha);
      const answer =
        blob.kind === "verified"
          ? statelessReadSchema.safeParse(Option.getOrUndefined(decodeJson(blob.bytes)))
          : null;
      if (!answer?.success) {
        gaps.push({
          role: "publication",
          reason: blob.kind === "missing" ? "missing" : "corrupt",
          subject: ref.data.read,
        });
        continue;
      }
      const { read, argsKey, inputs } = ref.data;
      publications.push({ read, argsKey, answer: answer.data, inputs });
    }

    const work: CapturedWork[] = [];
    for (const raw of snapshot.work) {
      const ref = storedWorkRefSchema.safeParse(Option.getOrUndefined(raw));
      if (!ref.success) {
        gaps.push({ role: "work", reason: "corrupt", subject: "*" });
        continue;
      }
      const blob = yield* verifiedBlob(ref.data.blobSha);
      const doc = blob.kind === "verified" ? decodeJson(blob.bytes) : Option.none();
      if (Option.isNone(doc)) {
        gaps.push({
          role: "work",
          reason: blob.kind === "missing" ? "missing" : "corrupt",
          subject: ref.data.key.route,
        });
        continue;
      }
      const { key, revision, blobSha, sizeBytes } = ref.data;
      work.push({ key, revision, sha256: blobSha, sizeBytes, doc: doc.value });
    }

    const { observedThrough, ...stored } = point.data;
    return Option.some({ point: stored, publications, work, observedThrough, gaps });
  });

  const stopped = (document: DocumentKey) =>
    authority
      .read((db) =>
        db
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(and(eq(historyKv.ns, NS_STOPPED), eq(historyKv.key, document)))
          .get(),
      )
      .pipe(
        Effect.map((row) => Option.fromUndefinedOr(row?.value)),
        Effect.catch(() =>
          Effect.succeed(Option.some("history.unavailable: History is unreadable")),
        ),
      );

  const consumedWork = Effect.fn("CheckpointHistory.consumedWork")(function* (ref: WorkInputRef) {
    const blob = yield* verifiedBlob(ref.sha256 as Sha256);
    return blob.kind === "verified" && blob.bytes.byteLength === ref.sizeBytes
      ? decodeJson(blob.bytes)
      : Option.none();
  });

  return CheckpointHistory.of({
    keep,
    record,
    list,
    stopped,
    at,
    consumedWork,
  });
});

/** Scoped `CheckpointHistory` Layer over `AuthorityDb`, `BlobStore` and the host's `WorkRoutes`. */
export const checkpointHistoryLayer: Layer.Layer<
  CheckpointHistory,
  never,
  AuthorityDb | BlobStore | WorkRoutes | SpaceObservations
> = Layer.effect(CheckpointHistory, makeCheckpointHistory);

/** Build a `CheckpointHistory` Layer with explicit retention / byte-cap overrides. */
export const checkpointHistoryLayerWith = (
  options: Partial<CheckpointHistoryLimitsConfig>,
): Layer.Layer<
  CheckpointHistory,
  never,
  AuthorityDb | BlobStore | WorkRoutes | SpaceObservations
> =>
  checkpointHistoryLayer.pipe(
    Layer.provide(
      Layer.succeed(CheckpointHistoryLimits, {
        maxBytes: options.maxBytes ?? DEFAULT_MAX_HISTORY_BYTES,
        maxPointsPerDocument: options.maxPointsPerDocument ?? DEFAULT_MAX_POINTS_PER_DOCUMENT,
      }),
    ),
  );
