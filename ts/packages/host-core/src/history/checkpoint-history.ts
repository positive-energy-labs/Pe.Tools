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
import { newestRead, readKv, SpaceObservations } from "../space/observations.ts";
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

const parseJson = (text: string): Option.Option<unknown> => {
  try {
    return Option.some(JSON.parse(text) as unknown);
  } catch {
    return Option.none();
  }
};
const parsePoint = (value: string) =>
  storedPointSchema.safeParse(Option.getOrUndefined(parseJson(value))).data;

const parseNonNegativeInt = (raw: string | undefined): number => {
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
};

type BlobHold = { readonly blobSha: Sha256; readonly sizeBytes: number };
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
const parseStoredBlobRefs = (rawJson: string): readonly BlobHold[] => {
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

type ImmutableRow = typeof NS_POINT | typeof NS_DOC_POINT | typeof NS_ANSWER | typeof NS_WORK;
type MutableRow =
  | typeof NS_PENDING
  | typeof NS_META
  | typeof NS_DOC_COUNT
  | typeof NS_DOC_SEQ
  | typeof NS_BLOB_REF;

const insertRow = (tx: CoreDb, ns: ImmutableRow, key: string, value: string) => {
  tx.insert(historyKv).values({ ns, key, value }).returning({ key: historyKv.key }).all();
};
const upsertRow = (tx: CoreDb, ns: MutableRow, key: string, value: string) => {
  tx.insert(historyKv)
    .values({ ns, key, value })
    .onConflictDoUpdate({ target: [historyKv.ns, historyKv.key], set: { value } })
    .returning({ key: historyKv.key })
    .all();
};
const deleteRow = (tx: CoreDb, ns: ImmutableRow | MutableRow | typeof NS_STOPPED, key: string) => {
  tx.delete(historyKv)
    .where(and(eq(historyKv.ns, ns), eq(historyKv.key, key)))
    .returning({ key: historyKv.key })
    .all();
};
const indexRows = (db: CoreDb, document: DocumentKey, order: typeof asc, limit: number) =>
  db
    .select({ key: historyKv.key, value: historyKv.value })
    .from(historyKv)
    .where(and(eq(historyKv.ns, NS_DOC_POINT), pendingRange(document)))
    .orderBy(order(historyKv.key))
    .limit(limit)
    .all();
const workRows = (db: CoreDb, pointId: string) =>
  db
    .select({ key: historyKv.key, value: historyKv.value })
    .from(historyKv)
    .where(
      and(
        eq(historyKv.ns, NS_WORK),
        gte(historyKv.key, `${pointId}:`),
        lt(historyKv.key, `${pointId};`),
      ),
    )
    .orderBy(asc(historyKv.key))
    .all();

const totalBytesOf = (db: CoreDb) => parseNonNegativeInt(readKv(db, NS_META, META_TOTAL_BYTES_KEY));
const pointCount = (db: CoreDb, document: DocumentKey) =>
  parseNonNegativeInt(readKv(db, NS_DOC_COUNT, document));

/** A fresh tally per pass. Count every hold, charge a blob only while its count is positive. */
const blobAccounting = (db: CoreDb) => {
  const refs = new Map<Sha256, BlobRefState>();
  const stateOf = ({ blobSha, sizeBytes }: BlobHold) => {
    let state = refs.get(blobSha);
    if (!state) {
      state = parseBlobRefState(readKv(db, NS_BLOB_REF, blobSha)) ?? { count: 0, sizeBytes };
      refs.set(blobSha, state);
    }
    return state;
  };
  const retain = (holds: readonly BlobHold[]) => {
    let added = 0;
    for (const hold of holds) {
      const state = stateOf(hold);
      if (state.count === 0) added += hold.sizeBytes;
      state.count++;
    }
    return added;
  };
  const release = (value: string) => {
    let freed = 0;
    for (const hold of parseStoredBlobRefs(value)) {
      const state = stateOf(hold);
      if (state.count > 0 && --state.count === 0) freed += state.sizeBytes;
    }
    return freed;
  };
  return { refs, retain, release };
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

  const upsertPending = (tx: CoreDb, key: string, pending: Pending) =>
    upsertRow(tx, NS_PENDING, key, JSON.stringify(pending));
  const deletePending = (tx: CoreDb, key: string) => deleteRow(tx, NS_PENDING, key);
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
    const allBlobRefs: readonly BlobHold[] = [...durable, ...consumedRefs, ...workEntries];
    const refMetaBytes = [...pubRefJsons, ...workRefJsons].reduce(
      (sum, json) => sum + sizeOf(json),
      0,
    );

    const storageFull = (neededBytes: number) =>
      new Refused({
        problem: "history.storage-full",
        message: `Checkpoint history byte cap exceeded (${neededBytes} > ${maxBytes} bytes)`,
        status: 507,
      });
    // Before putting Work, reject only if even the lower bound (without point metadata) won't fit.
    const minimumBytes = yield* authority
      .read((db) => {
        if (pointCount(db, document) >= maxPointsPerDocument) return 0;
        return totalBytesOf(db) + refMetaBytes + blobAccounting(db).retain(allBlobRefs);
      })
      .pipe(Effect.orElseSucceed(() => 0));
    if (minimumBytes > maxBytes) return yield* storageFull(minimumBytes);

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

    const commitResult: CommitResult = yield* authority
      .tx("history.record", (tx): CommitResult => {
        const seq = parseNonNegativeInt(readKv(tx, NS_DOC_SEQ, document)) + 1;
        const docCount = pointCount(tx, document);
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

        // Plan only. Returning a refusal commits the transaction, so no row may change yet.
        const excess = Math.max(0, docCount + 1 - maxPointsPerDocument);
        const index = excess ? indexRows(tx, document, asc, excess + 1) : [];
        const victims = index.slice(0, excess);
        const survivor = index[excess];
        const oldest = survivor
          ? Number.parseInt(survivor.key.slice(document.length + 1), 10)
          : seq;
        const deletions: Array<{ ns: ImmutableRow; key: string }> = [];
        const accounting = blobAccounting(tx);
        let freedBytes = 0;
        const releaseChild = (
          ns: typeof NS_WORK | typeof NS_ANSWER,
          row: { key: string; value: string },
        ) => {
          deletions.push({ ns, key: row.key });
          freedBytes += sizeOf(row.value) + accounting.release(row.value);
        };
        for (const row of victims) {
          deletions.push({ ns: NS_DOC_POINT, key: row.key });
          // An unreadable index identifies only itself. Never guess which point or Work to drop.
          const victim = parsePoint(row.value);
          if (!victim) continue;
          const pointId = victim.id;
          deletions.push({ ns: NS_POINT, key: pointId });
          freedBytes += sizeOf(readKv(tx, NS_POINT, pointId) ?? "");
          for (const child of workRows(tx, pointId)) releaseChild(NS_WORK, child);
        }

        // A standing Space answer given at another model state than this point's ends here, as if
        // asked again with no answer kept.
        const foreign = standingAt(documentRows(tx, document, SPACE_QUERY_READ), seq - 1)
          .filter((row) => !standsAt(SPACE_QUERY_READ, refBasisOf(row.value), basisId))
          .map((row) => row.slot);
        const asked = askedSlots === "every" ? "every" : new Set([...askedSlots, ...foreign]);
        const answerRows =
          victims.length > 0 || asked === "every" || [...asked].some((slot) => !sealing.has(slot))
            ? documentRows(tx, document)
            : [];
        const withdrawn = withdrawals(answerRows, asked, seq, sealing);
        const deadAnswers =
          victims.length > 0
            ? prunable(
                answerRows,
                oldest,
                seq,
                new Set([...sealing, ...withdrawn.map((row) => row.slot)]),
              )
            : [];
        for (const dead of deadAnswers) releaseChild(NS_ANSWER, dead);

        // A predecessor answer can outlive its point. Only now are all releases known.
        const addedBytes =
          sizeOf(pointJson) +
          refMetaBytes +
          withdrawn.reduce((sum, row) => sum + sizeOf(row.value), 0) +
          accounting.retain(allBlobRefs);
        const nextTotalBytes = Math.max(0, totalBytesOf(tx) - freedBytes + addedBytes);
        if (nextTotalBytes > maxBytes) return { ok: false, neededBytes: nextTotalBytes };

        for (const { ns, key } of deletions) deleteRow(tx, ns, key);
        upsertRow(tx, NS_DOC_SEQ, document, String(seq));
        upsertRow(tx, NS_DOC_COUNT, document, String(docCount + 1 - victims.length));
        insertRow(tx, NS_POINT, id, pointJson);
        insertRow(tx, NS_DOC_POINT, docPointKey(document, seq), pointJson);
        for (const [i, entry] of pubEntries.entries()) {
          const key = answerKey(document, entry.read, entry.argsKey, seq);
          insertRow(tx, NS_ANSWER, key, pubRefJsons[i]!);
        }
        for (const row of withdrawn) insertRow(tx, NS_ANSWER, row.key, row.value);
        for (const [i, value] of workRefJsons.entries())
          insertRow(tx, NS_WORK, `${id}:${padIndex(i)}`, value);

        deleteRow(tx, NS_STOPPED, document);
        for (const row of pending) deletePending(tx, row.key);
        for (const [sha, state] of accounting.refs) {
          if (state.count === 0) deleteRow(tx, NS_BLOB_REF, sha);
          else upsertRow(tx, NS_BLOB_REF, sha, formatBlobRefState(state));
        }
        upsertRow(tx, NS_META, META_TOTAL_BYTES_KEY, String(nextTotalBytes));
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

    if (!commitResult.ok) return yield* storageFull(commitResult.neededBytes);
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
    const rows = yield* authority
      .read((db) => indexRows(db, document, desc, maxPointsPerDocument))
      .pipe(Effect.catch(() => Effect.succeed([] as const)));
    const points: HistoryPoint[] = [];
    for (const row of rows) {
      const parsed = parsePoint(row.value);
      if (parsed?.document === document) {
        const { observedThrough: _, pinnedThrough: __, ...point } = parsed;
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
  const decodeJson = (bytes: Uint8Array) => parseJson(textDecoder.decode(bytes));

  /** The whole point: each unreadable input is a scoped gap beside every input that still reads. */
  const at = Effect.fn("CheckpointHistory.at")(function* (pointId: string) {
    const snapshot = yield* authority
      .read((db) => {
        const value = readKv(db, NS_POINT, pointId);
        const point = value === undefined ? undefined : parsePoint(value);
        if (!point) return null;
        // The answers standing at this point: each question's newest row at or before its seq.
        const answers = standingAt(documentRows(db, point.document), point.seq);
        return {
          point,
          pubs: answers.map((row) => parseJson(row.value)),
          work: workRows(db, pointId).map((row) => parseJson(row.value)),
        };
      })
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!snapshot) return Option.none();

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

    const { observedThrough, pinnedThrough, ...stored } = snapshot.point;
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
