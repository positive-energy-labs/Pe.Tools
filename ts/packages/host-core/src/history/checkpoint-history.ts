import {
  documentKeySchema,
  openingGapSchema,
  parseWorkKey,
  statelessReadResponse,
  workKeySchema,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { consumedInputsSchema, type WorkInputRef } from "../selection/schema.ts";
import { and, asc, desc, eq, gte, lt } from "drizzle-orm";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Result,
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
import { capturesNow, type LiveOpening } from "../space/live-state.ts";
import { newestRead, SpaceObservations } from "../space/observations.ts";
import { pinsCommittedThrough } from "../space/pin-seq.ts";
import type { FactClock } from "../reads/fact-clock.ts";
import { makeMovedFacts } from "../reads/reading-facts.ts";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { SPACE_QUERY_READ } from "../space/replay.ts";
import {
  answerKey,
  documentRows,
  NS_ANSWER,
  padSeq,
  pendingKey,
  pendingRange,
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
 * never blocks, delays, or fails; the document's staged answers are let go and its next point
 * withdraws every older answer, since it cannot know which questions the dropped asks named.
 */
export const MAX_KEEP_QUEUE = 512;

/** Questions one document may ask between points before its next point withdraws every older answer. */
const MAX_ASKED_SLOTS = 4096;

/**
 * The open document's opening at seal (`live-state.ts`), or null when it is not open; the seal then
 * reads the sources Revit reads in it now (`sourcesNow`). The host composition answers it from the Revit
 * roster; with no roster, or sources Revit cannot report, every point is sealed with no attested model
 * state (`HistoryPoint.basisId: null`), which only ever narrows what a point answers.
 */
export const HistoryOpening = Context.Reference<
  (document: DocumentKey) => Effect.Effect<LiveOpening>
>("pe/HistoryOpening", { defaultValue: () => () => Effect.succeed(null) });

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
/**
 * Per document and question (`<document>\0<read>\0<args>`), the next point seals a durable
 * answer or a storage gap. A `withdrawn` row ends one answer. The `*` slot ends every older
 * answer when asks were lost. The seal's own transaction consumes these rows.
 */
const NS_PENDING = "history_pending";
const EVERY_SLOT = "*";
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
  /** Pin membership watermark: the last pin sequence committed before this point's own commit. */
  pinnedThrough: z.number().int().nonnegative(),
  basisId: z.string().nullable(),
  openingGap: openingGapSchema.optional(),
});

// A failed put stays subject to the same staging budget and Space basis as the attempted
// answer. It names no blob, even if a readable winner happened to be on disk.
const answerAttemptSchema = z.strictObject({
  sizeBytes: z.number().int().nonnegative(),
  /** A Space answer's model state (`spaceBasisOf`), absent for every other read. */
  basisId: sha256Schema.optional(),
});
const publicationSchema = answerAttemptSchema.extend({
  blobSha: sha256Schema,
  inputs: consumedInputsSchema,
});
const gapSchema = answerAttemptSchema.extend({ gap: z.enum(["missing", "corrupt"]) });
const pendingOrder = { at: z.number().int().nonnegative() };
const pendingSchema = z.union([
  publicationSchema.extend(pendingOrder),
  gapSchema.extend(pendingOrder),
  z.strictObject({ ...pendingOrder, withdrawn: z.literal(true) }),
  z.strictObject({ every: z.literal(true) }),
]);
type Pending = z.output<typeof pendingSchema>;
interface PendingRow {
  readonly key: string;
  readonly slot: string;
  readonly pending: Pending;
}
/** A document's pending rows; an unreadable one counts as a lost ask (every older answer ends). */
const pendingRows = (db: CoreDb, document: DocumentKey): PendingRow[] =>
  db
    .select({ key: historyKv.key, value: historyKv.value })
    .from(historyKv)
    .where(and(eq(historyKv.ns, NS_PENDING), pendingRange(document)))
    .all()
    .map((row) => {
      let parsed: Pending = { every: true };
      try {
        parsed = pendingSchema.parse(JSON.parse(row.value));
      } catch {
        // Unreadable: treated as `every`.
      }
      return { key: row.key, slot: row.key.slice(document.length + 1), pending: parsed };
    });

const question = { read: z.string(), argsKey: z.string() };
const storedAnswerSchema = z.union([
  publicationSchema.extend(question),
  gapSchema.extend(question),
]);

/**
 * A Space answer stands at a point only when it was given at that point's own model state
 * (`rev-s1-saved-other-basis`): one given from another state (or an unknown one) is withdrawn there,
 * so `saved` refuses and an analysis reads the point's own evidence. Earlier points keep theirs.
 */
const standsAt = (read: string, answerBasis: string | undefined, pointBasis: string | null) =>
  read !== SPACE_QUERY_READ || (pointBasis !== null && answerBasis === pointBasis);
/** A stored answer ref's model state; an unreadable ref has none. */
const refBasisOf = (value: string) => {
  try {
    return storedAnswerSchema.safeParse(JSON.parse(value)).data?.basisId;
  } catch {
    return undefined;
  }
};
const answerProvenanceSchema = z.looseObject({
  provenance: z.looseObject({ observationId: z.string() }),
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

type WorkerCommand =
  | {
      readonly _tag: "keep";
      readonly document: DocumentKey;
      readonly read: string;
      readonly argsKey: string;
      /** None: asked with no answer to keep (`withdraw`). */
      readonly kept: Option.Option<{
        readonly publication: Publication;
        readonly retained: ReadonlyArray<Uint8Array>;
      }>;
    }
  | { readonly _tag: "dropped"; readonly document: DocumentKey }
  | { readonly _tag: "settled"; readonly reply: Deferred.Deferred<void> }
  | { readonly _tag: "close"; readonly reply: Deferred.Deferred<void> }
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
  AuthorityDb | BlobStore | FactClock | WorkRoutes | SpaceObservations | Scope.Scope
> = Effect.gen(function* () {
  const authority = yield* AuthorityDb;
  const workRoutes = yield* WorkRoutes;
  const observations = yield* SpaceObservations;
  const blobs = yield* BlobStore;
  // A sealed point moves its document's Timeline (`feedDep.document`).
  const moved = yield* makeMovedFacts;
  const rawLimits = yield* CheckpointHistoryLimits;
  const openingOf = yield* HistoryOpening;
  const maxBytes = Math.max(0, Math.trunc(rawLimits.maxBytes));
  const maxPointsPerDocument = Math.max(1, Math.trunc(rawLimits.maxPointsPerDocument));

  const queue = yield* Queue.unbounded<WorkerCommand>();
  const stagedBudget = Math.floor(maxBytes / STAGED_BUDGET_DIVISOR);
  /**
   * Documents whose pending row could not be written (the store refused it): their next point
   * withdraws every older answer. Volatile on purpose: it covers a refused write, not a restart.
   */
  const uncertain = new Set<DocumentKey>();
  /** Documents with a `dropped` marker queued; one per document bounds the queue. */
  const droppedQueued = new Set<DocumentKey>();
  let pendingKeeps = 0;
  let closed = false;

  const upsertPending = (tx: CoreDb, key: string, pending: Pending) => {
    const value = JSON.stringify(pending);
    tx.insert(historyKv)
      .values({ ns: NS_PENDING, key, value })
      .onConflictDoUpdate({ target: [historyKv.ns, historyKv.key], set: { value } })
      .returning({ key: historyKv.key })
      .all();
  };
  const deletePending = (tx: CoreDb, key: string) =>
    tx
      .delete(historyKv)
      .where(and(eq(historyKv.ns, NS_PENDING), eq(historyKv.key, key)))
      .returning({ key: historyKv.key })
      .all();
  /** A refused pending write leaves the document uncertain rather than its older answers standing. */
  const pendingTx = (document: DocumentKey, label: string, f: (tx: CoreDb) => void) =>
    authority
      .tx(label, f)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`history: ${document} pending ask could not be stored`, cause).pipe(
            Effect.andThen(Effect.sync(() => uncertain.add(document))),
          ),
        ),
      );

  /**
   * The `basisId` of the capture a Space answer's provenance names, or none when unknown. A
   * rehearsed answer is trial evidence: never kept, so no seal can count it.
   */
  const spaceBasisOf = (answer: unknown) => {
    const parsed = answerProvenanceSchema.safeParse(answer);
    return parsed.success
      ? observations.getById(parsed.data.provenance.observationId).pipe(
          Effect.map(
            Option.flatMap((record) =>
              record.origin.kind === "observed" ? Option.some(record.basisId) : Option.none(),
            ),
          ),
          Effect.orElseSucceed(() => Option.none<Sha256>()),
        )
      : Effect.succeed(Option.none<Sha256>());
  };

  /**
   * One ask, durably: its answer's bytes and consumed Work land in the store before the row names
   * them. Re-asking a question replaces its row; staged bytes past the document's budget are let go
   * oldest first (their questions stay asked), and an answer that cannot be kept stays asked too.
   */
  const processKeep = Effect.fn("CheckpointHistory.processKeep")(function* (
    document: DocumentKey,
    read: string,
    argsKey: string,
    kept: Option.Option<{
      readonly publication: Publication;
      readonly retained: ReadonlyArray<Uint8Array>;
    }>,
  ) {
    const slot = slotKey(read, argsKey);
    let staged: z.output<typeof publicationSchema | typeof gapSchema> | null = null;
    if (Option.isSome(kept)) {
      const { publication, retained } = kept.value;
      // A Space answer is kept with the model state its evidence was read at; unknown, not at all.
      const basisId =
        read === SPACE_QUERY_READ
          ? yield* spaceBasisOf(publication.answer.value)
          : Option.some(undefined);
      const encoded = yield* Effect.try({
        try: () => encodeJsonBytes(publication.answer),
        catch: () => undefined,
      }).pipe(Effect.option);
      if (
        Option.isSome(basisId) &&
        Option.isSome(encoded) &&
        encoded.value.byteLength <= stagedBudget
      ) {
        const landed = yield* Effect.forEach([encoded.value, ...retained], (bytes) =>
          blobs.put(bytes, true),
        ).pipe(Effect.result);
        staged = {
          sizeBytes: encoded.value.byteLength,
          basisId: basisId.value,
          ...(Result.isSuccess(landed)
            ? { blobSha: landed.success[0]!.sha256, inputs: publication.inputs }
            : { gap: landed.failure.code === "corrupt" ? "corrupt" : "missing" }),
        };
      }
    }
    yield* pendingTx(document, "history.pending", (tx) => {
      const rows = pendingRows(tx, document).filter((row) => row.slot !== slot);
      const every = rows.some((row) => "every" in row.pending);
      const at = Math.max(0, ...rows.map((row) => ("at" in row.pending ? row.pending.at : 0))) + 1;
      if (staged) upsertPending(tx, pendingKey(document, slot), { at, ...staged });
      else if (every) deletePending(tx, pendingKey(document, slot));
      else upsertPending(tx, pendingKey(document, slot), { at, withdrawn: true });
      // Oldest staged answers leave first once the document's staged bytes pass the budget.
      const stagedRows = rows
        .flatMap((row) => ("sizeBytes" in row.pending ? [{ ...row, pending: row.pending }] : []))
        .sort((a, b) => a.pending.at - b.pending.at);
      let total =
        (staged?.sizeBytes ?? 0) + stagedRows.reduce((n, r) => n + r.pending.sizeBytes, 0);
      for (const row of stagedRows) {
        if (total <= stagedBudget) break;
        total -= row.pending.sizeBytes;
        if (every) deletePending(tx, row.key);
        else upsertPending(tx, row.key, { at: row.pending.at, withdrawn: true });
      }
      // Too many questions to name: one marker ends every older answer instead.
      if (!every && rows.length + 1 > MAX_ASKED_SLOTS) {
        for (const row of rows) if ("withdrawn" in row.pending) deletePending(tx, row.key);
        if (!staged) deletePending(tx, pendingKey(document, slot));
        upsertPending(tx, pendingKey(document, EVERY_SLOT), { every: true });
      }
    });
  });

  /** A dropped ask may have superseded any staged answer: let them all go, end every older one. */
  const processDropped = (document: DocumentKey) =>
    pendingTx(document, "history.pending-dropped", (tx) => {
      for (const row of pendingRows(tx, document)) deletePending(tx, row.key);
      upsertPending(tx, pendingKey(document, EVERY_SLOT), { every: true });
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

    // What this point seals, as durably kept: every row is taken by the seal's own transaction (the
    // worker runs one command at a time, so nothing lands between this read and that commit).
    const pending = yield* authority
      .read((db) => pendingRows(db, document))
      .pipe(
        Effect.mapError(
          () =>
            new Refused({
              problem: "history.unavailable",
              message: "Failed to read the answers kept for checkpoint",
              status: 503,
            }),
        ),
      );
    const askedSlots: ReadonlySet<string> | "every" =
      uncertain.has(document) || pending.some((row) => "every" in row.pending)
        ? "every"
        : new Set(pending.map((row) => row.slot));
    const keptEntries = pending.flatMap(({ slot, pending: row }) => {
      if (!("sizeBytes" in row)) return [];
      const split = slot.indexOf("\0");
      const { at: _, ...answer } = row;
      return [{ read: slot.slice(0, split), argsKey: slot.slice(split + 1), ...answer }];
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
    // The model state the point was sealed at: the capture Revit read last, among those committed at
    // or below the watermark of exactly the document's model state now (its opening, revision and
    // the links Revit reads loaded in it). None open, attested or captured attests none: no answer is sealed `saved`.
    const opening = yield* openingOf(document);
    const atOpening =
      opening?.kind !== "open"
        ? []
        : yield* capturesNow(opening, observedThrough).pipe(
            Effect.provideService(SpaceObservations, observations),
            Effect.mapError(
              () =>
                new Refused({
                  problem: "history.unavailable",
                  message: "Failed to read the Space evidence of the open document for checkpoint",
                  status: 503,
                }),
            ),
          );
    const basisId = newestRead(atOpening)?.basisId ?? null;
    // Asked, but given at another model state: not sealed, so its older answer is withdrawn too.
    const pubEntries = keptEntries.filter((entry) => standsAt(entry.read, entry.basisId, basisId));
    const sealing = new Set(pubEntries.map((entry) => slotKey(entry.read, entry.argsKey)));
    // A gap ends the older answer's standing without pinning any bytes.
    const durable = pubEntries.filter((entry) => "blobSha" in entry);
    const consumedRefs = durable.flatMap((entry) =>
      entry.inputs.work.map((w) => ({ blobSha: w.sha256 as Sha256, sizeBytes: w.sizeBytes })),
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
    const pubRefJsons = pubEntries.map((entry) => JSON.stringify(entry));
    const workRefJsons = workEntries.map((entry) =>
      JSON.stringify({
        key: entry.key,
        revision: entry.revision,
        blobSha: entry.blobSha,
        sizeBytes: entry.sizeBytes,
      }),
    );
    const allBlobRefs: ReadonlyArray<{ readonly blobSha: Sha256; readonly sizeBytes: number }> = [
      ...durable,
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

    // Persist every document Work blob durably in BlobStore before committing (kept answers and
    // their consumed Work already are).
    for (const bytes of workEntries.map((entry) => entry.bytes)) {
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
          basisId,
          ...(opening?.kind === "gap" ? { openingGap: opening.gap } : {}),
        };
        // Read inside the seal's own transaction: exactly the pins committed before it.
        const pinnedThrough = pinsCommittedThrough(tx);
        const pointJson = JSON.stringify({ ...point, observedThrough, pinnedThrough });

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
        // A standing Space answer given at another model state than this point's ends here, as if
        // asked again with no answer kept.
        const foreign = standingAt(documentRows(tx, document, SPACE_QUERY_READ), seq - 1)
          .filter((row) => !standsAt(SPACE_QUERY_READ, refBasisOf(row.value), basisId))
          .map((row) => row.slot);
        const asked = askedSlots === "every" ? "every" : new Set([...askedSlots, ...foreign]);
        const answerRows =
          evictTargets.length > 0 ||
          asked === "every" ||
          [...asked].some((slot) => !sealing.has(slot))
            ? documentRows(tx, document)
            : [];
        const withdrawn = withdrawals(answerRows, asked, seq, sealing);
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
        // Taken by this point: what it sealed and what it withdrew. A refused seal keeps them.
        for (const row of pending) deletePending(tx, row.key);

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
        moved(tx, [feedDep.document(document)], atMs);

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
    yield* Effect.sync(() => uncertain.delete(document));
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
      if (cmd._tag === "settled") {
        yield* Deferred.succeed(cmd.reply, undefined);
      } else if (cmd._tag === "close") {
        yield* Deferred.succeed(cmd.reply, undefined);
        return yield* Effect.interrupt;
      } else if (cmd._tag === "dropped") {
        yield* Effect.sync(() => droppedQueued.delete(cmd.document));
        yield* processDropped(cmd.document);
      } else if (cmd._tag === "keep") {
        yield* Effect.sync(() => {
          pendingKeeps = Math.max(0, pendingKeeps - 1);
        });
        const keepExit = yield* Effect.exit(
          processKeep(cmd.document, cmd.read, cmd.argsKey, cmd.kept),
        );
        if (Exit.isFailure(keepExit) && Cause.hasInterrupts(keepExit.cause)) {
          return yield* keepExit;
        }
      } else if (closed) {
        yield* Deferred.fail(
          cmd.reply,
          new Refused({
            problem: "history.unavailable",
            message: "CheckpointHistory closed before sealing checkpoint",
            status: 503,
          }),
        );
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

  const running = yield* Effect.forkScoped(worker);

  // Runs before the worker is interrupted (finalizers run in reverse): every ask queued before the
  // close lands durably, so a clean restart never revives an answer asked again; queued seals fail.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      const reply = yield* Deferred.make<void>();
      Queue.offerUnsafe(queue, { _tag: "close", reply });
      yield* Effect.raceFirst(Deferred.await(reply), Fiber.await(running));
    }),
  );

  const enqueue = (
    document: DocumentKey,
    read: string,
    argsKey: string,
    kept: Extract<WorkerCommand, { _tag: "keep" }>["kept"],
  ) =>
    Effect.sync(() => {
      if (closed) return;
      if (pendingKeeps >= MAX_KEEP_QUEUE) {
        if (droppedQueued.has(document)) return;
        droppedQueued.add(document);
        Queue.offerUnsafe(queue, { _tag: "dropped", document });
        return;
      }
      pendingKeeps++;
      Queue.offerUnsafe(queue, { _tag: "keep", document, read, argsKey, kept });
    });
  const keep = (
    document: DocumentKey,
    publication: Publication,
    retained: ReadonlyArray<Uint8Array>,
  ) =>
    enqueue(
      document,
      publication.read,
      publication.argsKey,
      Option.some({ publication, retained }),
    );
  const withdraw = (document: DocumentKey, read: string, argsKey: string) =>
    enqueue(document, read, argsKey, Option.none());
  const settled = Effect.gen(function* () {
    if (closed) return;
    const reply = yield* Deferred.make<void>();
    Queue.offerUnsafe(queue, { _tag: "settled", reply });
    yield* Deferred.await(reply);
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
        const { observedThrough: _, pinnedThrough: __, ...point } = parsed.data;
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
      const ref = storedAnswerSchema.safeParse(Option.getOrUndefined(raw));
      if (!ref.success) {
        gaps.push({ role: "publication", reason: "corrupt", subject: "*" });
        continue;
      }
      if ("gap" in ref.data) {
        gaps.push({ role: "publication", reason: ref.data.gap, subject: ref.data.read });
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

    const { observedThrough, pinnedThrough, ...stored } = point.data;
    return Option.some({ point: stored, publications, work, observedThrough, pinnedThrough, gaps });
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
    withdraw,
    settled,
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
  AuthorityDb | BlobStore | FactClock | WorkRoutes | SpaceObservations
> = Layer.effect(CheckpointHistory, makeCheckpointHistory);

/** Build a `CheckpointHistory` Layer with explicit retention / byte-cap overrides. */
export const checkpointHistoryLayerWith = (
  options: Partial<CheckpointHistoryLimitsConfig>,
): Layer.Layer<
  CheckpointHistory,
  never,
  AuthorityDb | BlobStore | FactClock | WorkRoutes | SpaceObservations
> =>
  checkpointHistoryLayer.pipe(
    Layer.provide(
      Layer.succeed(CheckpointHistoryLimits, {
        maxBytes: options.maxBytes ?? DEFAULT_MAX_HISTORY_BYTES,
        maxPointsPerDocument: options.maxPointsPerDocument ?? DEFAULT_MAX_POINTS_PER_DOCUMENT,
      }),
    ),
  );
