/**
 * J5 · Revisit a sync. The host side of the private Revit spool (`<state>/cache/sync-spool`, C#
 * `SyncDigestStore`): every synchronize attempt Revit wrote, imported exactly once into `pe.db`.
 *
 * Per occurrence UUID: verify the digest bytes against the capture's SHA-256 and recompute its
 * `ContentId`, put the bytes in the durable `BlobStore` (bytes before references), then ONE authority
 * transaction commits the occurrence row (`kv` `sync_occ`, insert-if-absent) with its document index and
 * a `document-sync` host fact. Only after the commit does the host delete the spool files: it is the
 * only deleter. A crash anywhere re-imports exactly once on the next scan; a missing or unverifiable
 * blob is a dated gap.
 *
 * The host never decides that a capture was lost. An occurrence without its capture waits, however
 * long the capture takes: only Revit can tell a slow capture from a dead writer, so a later Revit
 * writes the failed outcome when the occurrence's writer process is provably gone (C#
 * `SyncSpool.SettleAbandoned`). A wall-clock deadline here once recorded slow captures as lost and
 * orphaned the late files.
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
import { Clock, type Context, Effect, Option } from "effect";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  contentIdOf,
  decodeDigest,
  diffDigests,
  MixedScopeError,
  type DigestDiff,
  type ElementVersionDigest,
} from "./sync-digest.ts";

const { kv, hostFact } = peDbSchema;
const NS_RECORD = "sync_occ";
const NS_DOCUMENT = "sync_occ_doc";

const gapSchema = z.strictObject({
  fromRevision: z.int().nullable().default(null),
  toRevision: z.int(),
  reason: z.string().min(1),
  count: z.int().positive(),
});
/** C# `SyncOccurrence` as the stored serializer spells it (nulls omitted). */
const spoolOccurrenceSchema = z.strictObject({
  schema: z.literal("pe.sync-occurrence/1"),
  id: z.uuid(),
  at: z.iso.datetime({ offset: true }),
  before: documentBasisSchema,
  after: documentBasisSchema,
  status: z.enum(["succeeded", "cancelled", "failed"]),
  synchronizer: z.string().nullable().default(null),
  gaps: z.array(gapSchema),
  /** The Revit process that owes this occurrence its capture (C# `SyncWriter`). */
  writer: z.strictObject({ pid: z.int().positive(), startedAt: z.iso.datetime({ offset: true }) }),
});
const outcomeSchema = z.enum(["captured", "no-change", "skipped", "failed", "unworkshared"]);
const spoolCaptureSchema = z.strictObject({
  schema: z.literal("pe.sync-capture/1"),
  id: z.uuid(),
  outcome: outcomeSchema,
  reason: z.string().nullable().default(null),
  scope: z.string().nullable().default(null),
  contentId: z.string().nullable().default(null),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .default(null),
  sizeBytes: z.int().nonnegative().nullable().default(null),
  rows: z.int().nonnegative().nullable().default(null),
  collectMs: z.int().nonnegative().nullable().default(null),
});
type SpoolCapture = z.output<typeof spoolCaptureSchema>;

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

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const docHead = (document: DocumentKey) => JSON.stringify(document);
const prefixRange = (head: string) => and(gt(kv.key, `${head}|`), lt(kv.key, `${head}}`));
const recordOf = (db: CoreDb, id: string) => {
  const row = db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, NS_RECORD), eq(kv.key, id)))
    .get();
  return row ? syncOccurrenceSchema.parse(JSON.parse(row.value)) : undefined;
};

const readJson = async (path: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

export interface ImportReport {
  readonly imported: ReadonlyArray<string>;
  /** Occurrences whose capture has not landed yet, however old; the next scan looks again. */
  readonly waiting: ReadonlyArray<string>;
  readonly rejected: ReadonlyArray<{ readonly file: string; readonly reason: string }>;
}

/** Test seams: a crash just before the commit or just after it must still import exactly once. */
export interface ImportHooks {
  readonly beforeCommit?: (id: string) => void;
  readonly afterCommit?: (id: string) => void;
}

/**
 * Verify a capture's bytes. Every refusal becomes a `failed` capture with its reason: the occurrence is
 * still recorded, and the blob is never stored under a claim it does not meet.
 */
const verifyCapture = (
  capture: SpoolCapture,
  bytes: Uint8Array | undefined,
): { readonly capture: SpoolCapture; readonly bytes: Uint8Array | null } => {
  if (!capture.sha256) return { capture, bytes: null };
  const failed = (reason: string) => ({
    capture: { ...capture, outcome: "failed" as const, reason, contentId: null },
    bytes: null,
  });
  if (!bytes) return failed("The digest bytes are missing from the spool.");
  if (bytes.byteLength !== capture.sizeBytes)
    return failed(
      `The digest is ${bytes.byteLength} bytes; the capture says ${capture.sizeBytes}.`,
    );
  let digest: ElementVersionDigest;
  try {
    digest = decodeDigest(bytes);
  } catch (error) {
    return failed(`The digest could not be decoded: ${String(error)}`);
  }
  if (digest.scope !== capture.scope)
    return failed(`The digest scope ${digest.scope} differs from the capture's ${capture.scope}.`);
  const contentId = contentIdOf(digest);
  if (contentId !== capture.contentId)
    return failed(`The digest content ID ${contentId} differs from Revit's ${capture.contentId}.`);
  return { capture, bytes };
};

/**
 * Scan the spool once. Safe to run concurrently with Revit writing (files land by atomic rename) and
 * repeatedly (insert-if-absent); callers serialize their own scans.
 */
export const importSyncSpool = Effect.fn("SyncHandoff.import")(function* (
  root: string,
  hooks: ImportHooks = {},
): Effect.fn.Return<ImportReport, Refused, AuthorityDb | BlobStore> {
  const authority = yield* AuthorityDb;
  const blobs = yield* BlobStore;
  const io = <A>(label: string, f: () => Promise<A>) =>
    Effect.tryPromise({
      try: f,
      catch: (e) => refused("sync.spool", 503, `${label}: ${String(e)}`),
    });
  const names = yield* io("Sync spool could not be listed", () =>
    readdir(root).catch((e: NodeJS.ErrnoException) =>
      e.code === "ENOENT" ? [] : Promise.reject(e),
    ),
  );
  const imported: string[] = [];
  const waiting: string[] = [];
  const rejected: Array<{ file: string; reason: string }> = [];
  const committed = (id: string) =>
    authority
      .read((db) => recordOf(db, id) !== undefined)
      .pipe(
        Effect.mapError(() => refused("sync.spool", 503, "Sync occurrences could not be read")),
      );
  // The occurrence file goes first: a host killed mid-delete leaves only capture files, swept below.
  const forget = (id: string) =>
    io("Sync spool files could not be removed", async () => {
      await rm(join(root, `${id}.sync.json`), { force: true });
      await Promise.all(
        [`${id}.capture.json`, `${id}.digest.json.gz`].map((f) =>
          rm(join(root, f), { force: true }),
        ),
      );
    });
  for (const name of names.filter((n) => n.endsWith(".sync.json")).sort()) {
    const parsed = spoolOccurrenceSchema.safeParse(
      yield* io("Sync occurrence could not be read", () => readJson(join(root, name))),
    );
    if (!parsed.success || `${parsed.data.id}.sync.json` !== name) {
      rejected.push({
        file: name,
        reason: parsed.success ? "name differs from id" : parsed.error.message,
      });
      continue;
    }
    const occurrence = parsed.data;
    const id = occurrence.id;
    const files = {
      capture: join(root, `${id}.capture.json`),
      digest: join(root, `${id}.digest.json.gz`),
    };
    // Delivered again after a commit (a host killed before deleting it): only forget it.
    if (yield* committed(id)) {
      yield* forget(id);
      imported.push(id);
      continue;
    }
    const now = yield* Clock.currentTimeMillis;
    const rawCapture = yield* io("Sync capture could not be read", () => readJson(files.capture));
    if (rawCapture === undefined) {
      waiting.push(id);
      continue;
    }
    const decoded = spoolCaptureSchema.safeParse(rawCapture);
    const capture: SpoolCapture =
      decoded.success && decoded.data.id === id
        ? decoded.data
        : spoolCaptureSchema.parse({
            schema: "pe.sync-capture/1",
            id,
            outcome: "failed",
            reason: "The capture outcome file is unreadable.",
          });
    const bytes = capture.sha256
      ? yield* io("Sync digest could not be read", () =>
          readFile(files.digest).then(
            (b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
            (e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : Promise.reject(e)),
          ),
        )
      : undefined;
    const verified = verifyCapture(capture, bytes);
    // Bytes before references: a crash after this put leaves an unreferenced byte, never a dangling row.
    const blob = verified.bytes
      ? yield* blobs
          .put(verified.bytes, true)
          .pipe(
            Effect.mapError(() => refused("sync.spool", 503, "Sync digest could not be stored")),
          )
      : null;
    const record: SyncOccurrence = {
      id,
      document: occurrence.after.key,
      at: new Date(Date.parse(occurrence.at)).toISOString(),
      before: occurrence.before,
      after: occurrence.after,
      status: occurrence.status,
      synchronizer: occurrence.synchronizer,
      gaps: occurrence.gaps,
      capture: {
        outcome: verified.capture.outcome,
        reason: verified.capture.reason,
        scope: verified.capture.scope,
        contentId: verified.capture.contentId,
        blob: blob ? { sha256: blob.sha256, sizeBytes: blob.sizeBytes } : null,
        rows: verified.capture.rows,
        collectMs: verified.capture.collectMs,
      },
      importedMs: now,
    };
    hooks.beforeCommit?.(id);
    yield* authority
      .tx("sync.occurrence.import", (tx) => {
        const landed = tx
          .insert(kv)
          .values({ ns: NS_RECORD, key: id, value: JSON.stringify(record) })
          .onConflictDoNothing()
          .returning({ key: kv.key })
          .all();
        if (landed.length === 0) return false;
        tx.insert(kv)
          .values({
            ns: NS_DOCUMENT,
            key: `${docHead(record.document)}|${record.at}|${id}`,
            value: id,
          })
          .returning({ key: kv.key })
          .all();
        tx.insert(hostFact)
          .values({
            kind: "document-sync",
            payloadJson: JSON.stringify({ kind: "document-sync", id, document: record.document }),
            createdMs: now,
          })
          .returning({ seq: hostFact.seq })
          .all();
        return true;
      })
      .pipe(
        Effect.mapError(() => refused("sync.spool", 503, "Sync occurrence could not be committed")),
      );
    hooks.afterCommit?.(id);
    // Committed (now or by an earlier scan): only now may the spool forget it.
    yield* forget(id);
    imported.push(id);
  }
  // Capture files whose occurrence file is gone. Revit always writes the occurrence first and only
  // the host deletes it, so these belong to a committed sync; anything else is left for the operator.
  const occurrences = new Set(names.filter((n) => n.endsWith(".sync.json")));
  for (const name of names.filter((n) => /\.(capture\.json|digest\.json\.gz)$/.test(n)).sort()) {
    const id = name.slice(0, name.indexOf("."));
    if (occurrences.has(`${id}.sync.json`)) continue;
    if (yield* committed(id)) yield* forget(id);
    else rejected.push({ file: name, reason: "no occurrence file and no committed sync" });
  }
  return { imported, waiting, rejected };
});

/**
 * One scan at a time over `root`, started now and again on each call; a call during a scan runs
 * exactly one more scan after it. Rejected files are logged and left for the operator.
 */
export function syncImporter(
  root: string,
  run: <A, E>(work: Effect.Effect<A, E>) => Promise<A>,
  services: Context.Context<AuthorityDb | BlobStore>,
) {
  let scan: Promise<void> | null = null;
  let again = false;
  const trigger = () => {
    if (scan) {
      again = true;
      return;
    }
    scan = run(importSyncSpool(root).pipe(Effect.provide(services)))
      .then(({ rejected }) => {
        for (const { file, reason } of rejected)
          console.warn(`Sync spool file ${file} was not imported: ${reason}`);
      })
      .catch((error) => console.warn("Sync spool import failed", error))
      .finally(() => {
        scan = null;
        if (again) {
          again = false;
          trigger();
        }
      });
  };
  trigger();
  return trigger;
}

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
