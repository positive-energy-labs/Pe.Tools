import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { and, count, eq, like, ne, sql } from "drizzle-orm";
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Option, Queue, Schema, Scope } from "effect";
import {
  recordingPointIdSchema,
  recordingPointSchema,
  truncationSchema,
  type InputKind,
  type RecordingPoint,
} from "@pe/agent-contracts";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import type { StateDirectory } from "@pe/host-contracts/kinds";
import { createCasStore, type CasPutResult } from "@pe/host-internal/cas";
import { inputIdentity } from "@pe/host-internal/input-occurrence";
import {
  FORMAT,
  captureFailureReason,
  readSetIdName,
  readSetRecordSchema,
  refuse,
  takingSchema,
  type CaptureJob,
  type InputReadSetRecord,
  type Outcome,
  type RecordingIdentity,
  type RecordingReader,
  type RecordingWriter,
  type Taking,
  type TakingInput,
} from "@pe/host-internal/input-recording";
import { canonicalJson } from "@pe/host-internal/native-read";
import type { InvalidRead } from "@pe/host-internal/read-errors";
import {
  blob,
  openCacheDbSync,
  reading,
  recordBlobRow,
  yieldEventLoopEffect,
  type DrizzleDb,
  type OpenedSqliteDatabase,
} from "@pe/host-internal/sqlite";

export interface RecordingBounds {
  readonly maxBytes: number;
  readonly maxTakings: number;
}

/** Bounded off-path capture queue capacity; overflow trips `capture.stop(..., "backlog")` without delaying live reads. */
const CAPTURE_QUEUE_CAPACITY = 1024;
/** Max takings drained per event-loop turn: keeps CPU slices short while outpacing bursty live reads. */
const CAPTURE_BATCH_SIZE = 8;
const STATS_ROW_ID = "recording:stats";
const STATS_ROW_KIND = "recording-stats";

type QueryDb = Pick<DrizzleDb, "select" | "insert" | "delete">;
type TxDb = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];
interface RecordingStats {
  readonly usedBytes: number;
  readonly takingCount: number;
  readonly pointCount: number;
}

const statsSchema = Schema.Struct({
  usedBytes: Schema.Number,
  takingCount: Schema.Number,
  pointCount: Schema.Number,
});
const manifestSchema = Schema.Struct({
  version: Schema.Literal(FORMAT),
  build: Schema.String,
  catalog: Schema.String,
});
const decodeStatsSync = Schema.decodeUnknownSync(Schema.fromJsonString(statsSchema));
const decodeTakingSync = Schema.decodeUnknownSync(Schema.fromJsonString(takingSchema));
const decodeReadSetSync = Schema.decodeUnknownSync(Schema.fromJsonString(readSetRecordSchema));
const decodePointSync = Schema.decodeUnknownSync(Schema.fromJsonString(recordingPointSchema));

const dbFinalizer = new FinalizationRegistry<OpenedSqliteDatabase>((handle) => {
  try {
    handle.close();
  } catch {
    // Ignore close errors during GC cleanup.
  }
});

/** The generated native catalog a bundle was recorded against; any contract change is a new bundle. */
export const nativeCatalogIdentity = () =>
  createHash("sha256").update(JSON.stringify(hostOpCatalog)).digest("hex");

const decodeTakingOrUndefined = (jsonText: string): Taking | undefined => {
  try {
    return decodeTakingSync(jsonText);
  } catch {
    return undefined;
  }
};
const observationSha = (kind: string, outputVersion: string, bytes: string) =>
  createHash("sha256").update(`${kind}\n${outputVersion}\n${bytes}`).digest("hex");
const observationOf = (taking: Taking) =>
  taking.outcome.kind === "answered" || taking.outcome.kind === "observed"
    ? taking.outcome.observation
    : null;
const isInputKind = (value: string): value is InputKind =>
  value === "resource" ||
  value === "native" ||
  value === "document" ||
  value === "files" ||
  value === "marks" ||
  value === "work";
const toInvalidRead = (error: unknown): InvalidRead =>
  error && typeof error === "object" && "_tag" in error
    ? (error as InvalidRead)
    : refuse("io", String(error), 500);

const metaById = (db: QueryDb, id: string): string | undefined =>
  db
    .select({ metadataJson: reading.metadataJson })
    .from(reading)
    .where(eq(reading.id, id))
    .limit(1)
    .get()?.metadataJson;
const hasReading = (db: QueryDb, id: string): boolean =>
  Boolean(db.select({ id: reading.id }).from(reading).where(eq(reading.id, id)).limit(1).get());
const scopeKeysOf = (db: QueryDb, kind: string): string[] =>
  db
    .select({ scopeKey: reading.scopeKey })
    .from(reading)
    .where(eq(reading.kind, kind))
    .orderBy(sql`rowid ASC`)
    .all()
    .map((r) => r.scopeKey);
const upsertReading = (
  db: QueryDb,
  row: { id: string; kind: string; scopeKey: string; stamp: string; metadataJson: string },
) =>
  db
    .insert(reading)
    .values({
      id: row.id,
      kind: row.kind,
      scopeKey: row.scopeKey,
      state: "ready",
      capturedAt: row.stamp,
      completedAt: row.stamp,
      metadataJson: row.metadataJson,
    })
    .onConflictDoUpdate({
      target: reading.id,
      set: { completedAt: row.stamp, metadataJson: row.metadataJson },
    })
    .run();

const computeFullStats = (db: QueryDb): RecordingStats => {
  const meta = db
    .select({ bytes: sql<number>`COALESCE(SUM(LENGTH(CAST(${reading.metadataJson} AS BLOB))), 0)` })
    .from(reading)
    .where(and(like(reading.kind, "recording-%"), ne(reading.kind, STATS_ROW_KIND)))
    .get();
  const blobs = db
    .select({ bytes: sql<number>`COALESCE(SUM(${blob.sizeBytes}), 0)` })
    .from(blob)
    .where(eq(blob.kind, "recording-blob"))
    .get();
  const takings = db
    .select({ count: count() })
    .from(reading)
    .where(eq(reading.kind, "recording-taking"))
    .get();
  const points = db
    .select({ count: count() })
    .from(reading)
    .where(eq(reading.kind, "recording-point"))
    .get();
  return {
    usedBytes: Number(meta?.bytes ?? 0) + Number(blobs?.bytes ?? 0),
    takingCount: Number(takings?.count ?? 0),
    pointCount: Number(points?.count ?? 0),
  };
};
const readStats = (db: QueryDb): RecordingStats => {
  const raw = metaById(db, STATS_ROW_ID);
  if (raw) {
    try {
      return decodeStatsSync(raw);
    } catch {
      // Rebuild below if stats row was damaged.
    }
  }
  return computeFullStats(db);
};
const writeStats = (db: QueryDb, stats: RecordingStats, stamp: string) =>
  upsertReading(db, {
    id: STATS_ROW_ID,
    kind: STATS_ROW_KIND,
    scopeKey: "bundle",
    stamp,
    metadataJson: JSON.stringify(stats),
  });

const decodeLegacyManifestRefusal = (dir: string): InvalidRead | null => {
  const legacyPath = join(dir, "manifest.json");
  if (!existsSync(legacyPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(legacyPath, "utf8")) as { readonly version?: unknown };
    return refuse(
      "mismatch",
      `Recording format ${JSON.stringify(parsed?.version)} is not format ${FORMAT}; record it again`,
    );
  } catch {
    return refuse("tamper", "Recording manifest is damaged");
  }
};

const openBundleState = (
  dir: string,
  identity: RecordingIdentity,
  bounds: RecordingBounds,
  writable: boolean,
) => {
  const dbPath = join(dir, "cache.db");
  const cas = createCasStore(dir);
  const sameIdentity = (found: RecordingIdentity) =>
    found.build === identity.build && found.catalog === identity.catalog;

  if (!writable && !existsSync(dbPath)) {
    const legacy = decodeLegacyManifestRefusal(dir);
    if (legacy) throw legacy;
    throw refuse("missing", `No recording bundle at ${dir}`, 404);
  }

  let db: OpenedSqliteDatabase;
  try {
    db = openCacheDbSync(dbPath);
  } catch {
    if (!writable) throw refuse("tamper", "Recording database is damaged");
    for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
    try {
      db = openCacheDbSync(dbPath);
    } catch (retryError) {
      throw refuse("io", String(retryError), 500);
    }
  }

  try {
    if (writable) {
      // Recording bundles are hard-bounded (default 10k takings / ~12 MB WAL). Deferring WAL
      // checkpoint to close() prevents mid-session synchronous fsync stalls on the event loop.
      db.raw.exec("PRAGMA wal_autocheckpoint = 0;");
    }
    const stamp = new Date().toISOString();
    const manifestJson = metaById(db.db, "recording:manifest");

    if (!manifestJson) {
      if (!writable) throw refuse("missing", `No recording bundle at ${dir}`, 404);
      upsertReading(db.db, {
        id: "recording:manifest",
        kind: "recording-manifest",
        scopeKey: "bundle",
        stamp,
        metadataJson: JSON.stringify({ version: FORMAT, ...identity }),
      });
    } else {
      let versionField: unknown;
      let parsedManifest: { version: typeof FORMAT; build: string; catalog: string } | null = null;
      try {
        const rawObj = JSON.parse(manifestJson) as { readonly version?: unknown };
        versionField = rawObj?.version;
        parsedManifest = Schema.decodeUnknownSync(manifestSchema)(rawObj);
      } catch {
        parsedManifest = null;
      }

      if (!parsedManifest || !sameIdentity(parsedManifest)) {
        if (!writable) {
          if (versionField !== undefined && versionField !== FORMAT) {
            throw refuse(
              "mismatch",
              `Recording format ${JSON.stringify(versionField)} is not format ${FORMAT}; record it again`,
            );
          }
          if (!parsedManifest) throw refuse("tamper", "Recording manifest is damaged");
          throw refuse(
            "mismatch",
            `Recording was made by build ${parsedManifest.build} against another catalog; it cannot answer this host`,
          );
        }
        // ADR 0065: writer resets foreign/corrupt state cleanly.
        db.db.transaction(
          (tx) => {
            tx.delete(reading).where(like(reading.kind, "recording-%")).run();
            tx.delete(blob).where(eq(blob.kind, "recording-blob")).run();
            upsertReading(tx, {
              id: "recording:manifest",
              kind: "recording-manifest",
              scopeKey: "bundle",
              stamp,
              metadataJson: JSON.stringify({ version: FORMAT, ...identity }),
            });
          },
          { behavior: "immediate" },
        );
      }
    }

    if (!writable) {
      for (const row of db.db
        .select({ metadataJson: reading.metadataJson })
        .from(reading)
        .where(eq(reading.kind, "recording-taking"))
        .orderBy(sql`rowid ASC`)
        .all()) {
        try {
          decodeTakingSync(row.metadataJson);
        } catch {
          throw refuse("tamper", "Recording takings are damaged");
        }
      }
      for (const id of scopeKeysOf(db.db, "recording-read-set")) {
        try {
          Schema.decodeUnknownSync(readSetIdName)(id);
        } catch {
          throw refuse("tamper", `Read-set id ${id} is not host minted`);
        }
      }
      const pointIds = scopeKeysOf(db.db, "recording-point");
      if (pointIds.length > bounds.maxTakings) {
        throw refuse("full", "Recording has too many point metadata files", 507);
      }
      for (const id of pointIds) {
        try {
          Schema.decodeUnknownSync(recordingPointIdSchema)(id);
        } catch {
          throw refuse("tamper", `Point id ${id} is not host minted`);
        }
      }
    }

    const stats = computeFullStats(db.db);
    if (stats.pointCount > bounds.maxTakings) {
      throw refuse("full", "Recording has too many point metadata files", 507);
    }
    if (stats.usedBytes > bounds.maxBytes || stats.takingCount > bounds.maxTakings) {
      throw refuse("full", "Recording exceeds its bounds", 507);
    }
    if (writable) {
      db.db.transaction((tx) => writeStats(tx, computeFullStats(tx), stamp), {
        behavior: "immediate",
      });
    }

    const truncJson = metaById(db.db, "recording:truncation");
    let truncation: RecordingReader["truncation"] = null;
    if (truncJson) {
      try {
        truncation = truncationSchema.parse(JSON.parse(truncJson));
      } catch {
        if (!writable) throw refuse("tamper", "Recording truncation marker is damaged");
      }
    }

    return { db, cas, truncation };
  } catch (error) {
    db.close();
    throw error;
  }
};

const makeReader = (
  db: OpenedSqliteDatabase,
  cas: ReturnType<typeof createCasStore>,
  identity: RecordingIdentity,
  truncation: RecordingReader["truncation"],
  writable: boolean,
): RecordingReader => {
  const sameIdentity = (found: RecordingIdentity) =>
    found.build === identity.build && found.catalog === identity.catalog;
  const takingById = (id: string): Taking | undefined => {
    const raw = metaById(db.db, `recording:taking:${id}`);
    return raw ? decodeTakingOrUndefined(raw) : undefined;
  };
  const validKeys = <A>(kind: string, decode: (key: string) => A): A[] =>
    scopeKeysOf(db.db, kind).flatMap((key) => {
      try {
        return [decode(key)];
      } catch {
        return [];
      }
    });

  return {
    identity,
    takingCursor: () => readStats(db.db).takingCount,
    takingAt: (cursor) => {
      if (!Number.isInteger(cursor) || cursor < 0) return undefined;
      const row =
        db.db
          .select({ metadataJson: reading.metadataJson })
          .from(reading)
          .where(and(eq(reading.kind, "recording-taking"), eq(reading.pointerSlot, String(cursor))))
          .limit(1)
          .get() ??
        db.db
          .select({ metadataJson: reading.metadataJson })
          .from(reading)
          .where(eq(reading.kind, "recording-taking"))
          .orderBy(sql`rowid ASC`)
          .limit(1)
          .offset(cursor)
          .get();
      return row ? decodeTakingOrUndefined(row.metadataJson) : undefined;
    },
    points: {
      ids: () => validKeys("recording-point", Schema.decodeUnknownSync(recordingPointIdSchema)),
      get: Effect.fn("Recording.point")(function* (id: string) {
        const name = yield* Schema.decodeUnknownEffect(recordingPointIdSchema)(id).pipe(
          Effect.mapError(() => refuse("point", "Point id is not host minted")),
        );
        const raw = yield* Effect.try({
          try: () => metaById(db.db, `recording:point:${name}`),
          catch: (error) => refuse("io", String(error), 500),
        });
        if (!raw) return yield* refuse("point", "No such recording point");
        let point: RecordingPoint;
        try {
          point = decodePointSync(raw);
        } catch {
          return yield* refuse("tamper", "Point metadata is damaged");
        }
        if (point.id !== name || !sameIdentity(point.identity)) {
          return yield* refuse("mismatch", "Point belongs to another build, catalog or name");
        }
        return point;
      }),
    },
    candidates: (wanted: string) =>
      db.db
        .select({ metadataJson: reading.metadataJson })
        .from(reading)
        .where(and(eq(reading.kind, "recording-taking"), eq(reading.documentKey, wanted)))
        .orderBy(sql`rowid ASC`)
        .all()
        .flatMap((row) => {
          const decoded = decodeTakingOrUndefined(row.metadataJson);
          return decoded ? [decoded] : [];
        }),
    taking: takingById,
    observation: Effect.fn("Recording.observation")(function* (taking: Taking) {
      const obsSha = observationOf(taking);
      if (obsSha === null) return yield* refuse("miss", "This taking holds no observation");
      const row = yield* Effect.try({
        try: () =>
          db.db
            .select({ blobSha: reading.blobSha })
            .from(reading)
            .where(eq(reading.id, `recording:obs:${obsSha}`))
            .limit(1)
            .get(),
        catch: (error) => refuse("io", String(error), 500),
      });
      if (!row?.blobSha) {
        return yield* refuse(
          writable ? "miss" : "tamper",
          writable ? "No such observation" : `Observation ${obsSha} is missing`,
        );
      }
      let bytes: Buffer | null;
      try {
        bytes = cas.getBytes(row.blobSha, { verify: true });
      } catch {
        return yield* refuse("tamper", `Observation ${obsSha} does not hash to its name`);
      }
      if (!bytes) {
        return yield* refuse(
          writable ? "miss" : "tamper",
          writable ? "No such observation" : `Observation ${obsSha} is missing`,
        );
      }
      const text = bytes.toString("utf8");
      if (observationSha(taking.input.kind, taking.outputVersion, text) !== obsSha) {
        return yield* refuse("tamper", `Observation ${obsSha} does not hash to its name`);
      }
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(text).pipe(
        Effect.mapError(() => refuse("tamper", `Observation ${obsSha} is not JSON`)),
      );
    }),
    coverage: () =>
      db.db
        .selectDistinct({ filterKey: reading.filterKey })
        .from(reading)
        .where(eq(reading.kind, "recording-taking"))
        .all()
        .flatMap((row) => (row.filterKey && isInputKind(row.filterKey) ? [row.filterKey] : [])),
    truncation,
    readSets: {
      ids: () => validKeys("recording-read-set", Schema.decodeUnknownSync(readSetIdName)),
      get: Effect.fn("Recording.readSet")(function* (id: string) {
        const name = yield* Schema.decodeUnknownEffect(readSetIdName)(id).pipe(
          Effect.mapError(() => refuse("context", "Read-set id is not host minted")),
        );
        const raw = yield* Effect.try({
          try: () => metaById(db.db, `recording:read-set:${name}`),
          catch: (error) => refuse("io", String(error), 500),
        });
        if (!raw) return yield* refuse("context", `No read set ${name} in this recording`);
        let record: InputReadSetRecord;
        try {
          record = decodeReadSetSync(raw);
        } catch {
          return yield* refuse("tamper", `Read set ${name} is damaged or retired`);
        }
        if (record.id !== name || !sameIdentity(record.identity)) {
          return yield* refuse("mismatch", `Read set ${name} belongs to another build or name`);
        }
        const seen = new Set<string>();
        for (const entry of record.inputs) {
          const occurrence = canonicalJson([inputIdentity(entry.input), entry.scope, entry.start]);
          if (seen.has(occurrence)) {
            return yield* refuse("ambiguous", `Read set ${name} names one input occurrence twice`);
          }
          seen.add(occurrence);
          const taking = takingById(entry.takingId);
          if (
            !taking ||
            inputIdentity(taking.input) !== inputIdentity(entry.input) ||
            taking.scope !== entry.scope
          ) {
            return yield* refuse("mismatch", `Read set ${name} links a taking of another input`);
          }
        }
        for (const takingId of Object.values(record.takingLinks)) {
          if (!takingById(takingId)) {
            return yield* refuse("miss", `Read set ${name} links a missing taking`);
          }
        }
        return record;
      }),
    },
  };
};

/** Opens an existing `cache.db` + CAS recording bundle for replay. */
export const openRecordingReader = (
  dir: string,
  identity: RecordingIdentity,
  bounds: RecordingBounds,
): Effect.Effect<RecordingReader, InvalidRead> =>
  Effect.gen(function* () {
    const state = yield* Effect.try({
      try: () => openBundleState(dir, identity, bounds, false),
      catch: toInvalidRead,
    });
    const reader = makeReader(state.db, state.cas, identity, state.truncation, false);
    const ambientScope = yield* Effect.serviceOption(Scope.Scope);
    if (Option.isSome(ambientScope)) {
      yield* Scope.addFinalizer(
        ambientScope.value,
        Effect.sync(() => state.db.close()),
      );
    } else {
      dbFinalizer.register(reader, state.db);
    }
    return reader;
  });

type CaptureWork =
  | { readonly kind: "job"; readonly job: CaptureJob }
  | { readonly kind: "barrier"; readonly done: Deferred.Deferred<void> };

interface PreparedTaking {
  readonly job?: CaptureJob;
  readonly holds: boolean;
  readonly bytes: string;
  readonly obsSha: string;
  readonly obsId: string;
  readonly at: number;
  readonly stamp: string;
  readonly taking: Taking;
  readonly takingJson: string;
  readonly takingBytes: number;
  put: CasPutResult | null;
}

/** Opens or creates a `cache.db` + CAS recording bundle for live capture. */
export const openRecordingWriter = Effect.fn("Recording.writer")(function* (
  storage: StateDirectory,
  identity: RecordingIdentity,
  bounds: RecordingBounds,
) {
  const state = yield* Effect.try({
    try: () => openBundleState(storage.path, identity, bounds, true),
    catch: toInvalidRead,
  });
  const { db, cas } = state;
  let attempts = 0;
  let truncated = state.truncation;
  let closed = false;
  let closeStarted: Deferred.Deferred<void> | null = null;
  const clock = yield* Clock.Clock;
  const reader = makeReader(db, cas, identity, truncated, true);

  const runTx = <A>(fn: (tx: TxDb) => A): Effect.Effect<A, InvalidRead> =>
    Effect.try({
      try: () => {
        let result!: A;
        db.db.transaction(
          (tx) => {
            result = fn(tx);
          },
          { behavior: "immediate" },
        );
        return result;
      },
      catch: toInvalidRead,
    });

  const insertTakingTx = (
    tx: TxDb,
    stats: RecordingStats,
    item: PreparedTaking,
  ): RecordingStats | null => {
    const obsExists = item.holds ? hasReading(tx, item.obsId) : true;
    const blobExists =
      item.holds && item.put
        ? Boolean(
            tx
              .select({ sha256: blob.sha256 })
              .from(blob)
              .where(eq(blob.sha256, item.put.sha256))
              .limit(1)
              .get(),
          )
        : true;
    const nextBytes =
      stats.usedBytes +
      item.takingBytes +
      (item.holds && !obsExists ? 2 : 0) +
      (item.holds && item.put && !blobExists ? item.put.sizeBytes : 0);
    if (stats.takingCount >= bounds.maxTakings || nextBytes > bounds.maxBytes) return null;
    if (item.holds && item.put) {
      recordBlobRow(db.raw, item.put.sha256, "recording-blob", item.put.sizeBytes, item.at);
      tx.insert(reading)
        .values({
          id: item.obsId,
          kind: "recording-obs",
          scopeKey: item.obsSha,
          blobSha: item.put.sha256,
          state: "ready",
          capturedAt: item.stamp,
          completedAt: item.stamp,
          metadataJson: "{}",
        })
        .onConflictDoNothing()
        .run();
    }
    tx.insert(reading)
      .values({
        id: `recording:taking:${item.taking.id}`,
        kind: "recording-taking",
        scopeKey: item.taking.scope,
        documentKey: inputIdentity(item.taking.input),
        filterKey: item.taking.input.kind,
        pointerSlot: String(stats.takingCount),
        state: "ready",
        capturedAt: item.stamp,
        completedAt: item.stamp,
        metadataJson: item.takingJson,
      })
      .run();
    return { ...stats, usedBytes: nextBytes, takingCount: stats.takingCount + 1 };
  };

  const prepareTaking = (
    input: TakingInput,
    outcome: Outcome,
    job?: CaptureJob,
  ): PreparedTaking => {
    const holds = outcome.kind === "answered" || outcome.kind === "observed";
    const bytes = holds ? canonicalJson(outcome.value) : "";
    const obsSha = holds ? observationSha(input.input.kind, input.outputVersion, bytes) : "";
    const at = clock.currentTimeMillisUnsafe();
    const stamp = new Date(at).toISOString();
    const taking: Taking = {
      version: FORMAT,
      id: randomUUID(),
      at,
      ...input,
      outcome:
        outcome.kind === "answered"
          ? { kind: "answered", observation: obsSha, ...outcome.answer }
          : outcome.kind === "observed"
            ? { kind: "observed", observation: obsSha }
            : outcome,
    };
    const takingJson = JSON.stringify(taking);
    return {
      job,
      holds,
      bytes,
      obsSha,
      obsId: `recording:obs:${obsSha}`,
      at,
      stamp,
      taking,
      takingJson,
      takingBytes: Buffer.byteLength(takingJson, "utf8"),
      put: null,
    };
  };

  const stopCapture: RecordingWriter["capture"]["stop"] = (at, reason, source) =>
    Effect.suspend(() => {
      if (truncated) return Effect.void;
      const op = truncationSchema.shape.op.safeParse(source.op);
      const marker = {
        at,
        stoppedAt: clock.currentTimeMillisUnsafe(),
        reason,
        site: source.site,
        op: op.success ? op.data : "unknown",
      } as const;
      truncated = marker;
      const stamp = new Date(marker.stoppedAt).toISOString();
      const markerJson = JSON.stringify(marker);
      const markerBytes = Buffer.byteLength(markerJson, "utf8");
      return runTx((tx) => {
        const existing = metaById(tx, "recording:truncation");
        if (existing) {
          try {
            const parsed = truncationSchema.safeParse(JSON.parse(existing));
            if (parsed.success) {
              truncated = parsed.data;
              return;
            }
          } catch {
            // Rejected truncation row is replaced by an explicit stop.
          }
        }
        const prevBytes = existing ? Buffer.byteLength(existing, "utf8") : 0;
        const stats = readStats(tx);
        upsertReading(tx, {
          id: "recording:truncation",
          kind: "recording-truncation",
          scopeKey: "bundle",
          stamp,
          metadataJson: markerJson,
        });
        writeStats(tx, { ...stats, usedBytes: stats.usedBytes - prevBytes + markerBytes }, stamp);
      }).pipe(Effect.orElseSucceed(() => undefined));
    });

  const persistJobBatch = (jobs: readonly CaptureJob[]): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (truncated || jobs.length === 0) return;
      const prepared: PreparedTaking[] = [];
      let failedJob: { job: CaptureJob; reason: Parameters<typeof stopCapture>[1] } | null = null;
      for (const job of jobs) {
        if (truncated) return;
        const exit = yield* Effect.exit(job.prepare());
        if (Exit.isFailure(exit)) {
          failedJob = { job, reason: captureFailureReason(exit.cause) };
          break;
        }
        if (exit.value !== null) {
          prepared.push(prepareTaking(exit.value.input, exit.value.outcome, job));
        }
      }
      if (prepared.length === 0) {
        if (failedJob) yield* stopCapture(failedJob.job.at, failedJob.reason, failedJob.job);
        return;
      }

      const baseStats = yield* Effect.try({
        try: () => readStats(db.db),
        catch: toInvalidRead,
      }).pipe(
        Effect.catch((error) =>
          stopCapture(
            prepared[0]!.job!.at,
            captureFailureReason(Cause.fail(error)),
            prepared[0]!.job!,
          ).pipe(Effect.as(null)),
        ),
      );
      if (!baseStats) return;

      const toWrite: PreparedTaking[] = [];
      const seenObs = new Set<string>();
      let estCount = baseStats.takingCount;
      let estBytes = baseStats.usedBytes;
      for (const item of prepared) {
        if (estCount >= bounds.maxTakings) break;
        let obsNew = false;
        let blobBytes = 0;
        if (item.holds && !seenObs.has(item.obsId)) {
          const exists = yield* Effect.try({
            try: () => hasReading(db.db, item.obsId),
            catch: toInvalidRead,
          }).pipe(Effect.orElseSucceed(() => false));
          seenObs.add(item.obsId);
          if (!exists) {
            obsNew = true;
            blobBytes = Buffer.byteLength(item.bytes, "utf8");
          }
        }
        const delta = item.takingBytes + (obsNew ? 2 + blobBytes : 0);
        if (estBytes + delta > bounds.maxBytes) break;
        estCount++;
        estBytes += delta;
        if (obsNew) toWrite.push(item);
      }

      if (toWrite.length > 0) {
        const casExit = yield* Effect.exit(
          Effect.forEach(
            toWrite,
            (item) =>
              Effect.tryPromise({
                try: () => cas.putBytesAsync(Buffer.from(item.bytes, "utf8"), { sync: false }),
                catch: toInvalidRead,
              }).pipe(Effect.tap((put) => Effect.sync(() => void (item.put = put)))),
            { concurrency: CAPTURE_BATCH_SIZE, discard: true },
          ),
        );
        if (Exit.isFailure(casExit)) {
          yield* stopCapture(
            toWrite[0]!.job!.at,
            captureFailureReason(casExit.cause),
            toWrite[0]!.job!,
          );
          return;
        }
      }

      const txExit = yield* Effect.exit(
        runTx((tx) => {
          let stats = readStats(tx);
          const committed: PreparedTaking[] = [];
          let fullItem: PreparedTaking | null = null;
          let lastStamp = prepared[0]!.stamp;
          for (const item of prepared) {
            const next = insertTakingTx(tx, stats, item);
            if (!next) {
              fullItem = item;
              break;
            }
            stats = next;
            lastStamp = item.stamp;
            committed.push(item);
          }
          if (committed.length > 0) writeStats(tx, stats, lastStamp);
          return { committed, fullItem };
        }),
      );
      if (Exit.isFailure(txExit)) {
        yield* stopCapture(
          prepared[0]!.job!.at,
          captureFailureReason(txExit.cause),
          prepared[0]!.job!,
        );
        return;
      }

      for (const item of txExit.value.committed) {
        const obsExit = yield* Effect.exit(item.job!.observe(item.taking));
        if (Exit.isFailure(obsExit)) {
          yield* stopCapture(item.job!.at, captureFailureReason(obsExit.cause), item.job!);
          return;
        }
      }
      if (txExit.value.fullItem) {
        yield* stopCapture(txExit.value.fullItem.job!.at, "full", txExit.value.fullItem.job!);
      } else if (failedJob) {
        yield* stopCapture(failedJob.job.at, failedJob.reason, failedJob.job);
      }
    });

  const queue = yield* Queue.bounded<CaptureWork, Cause.Done>(CAPTURE_QUEUE_CAPACITY);
  const runBatch = (batch: readonly CaptureWork[]): Effect.Effect<void> =>
    Effect.gen(function* () {
      let pendingJobs: CaptureJob[] = [];
      for (const item of batch) {
        if (item.kind === "job") {
          pendingJobs.push(item.job);
        } else {
          if (pendingJobs.length > 0) {
            yield* persistJobBatch(pendingJobs);
            pendingJobs = [];
          }
          yield* Deferred.succeed(item.done, undefined);
        }
      }
      if (pendingJobs.length > 0) yield* persistJobBatch(pendingJobs);
      yield* yieldEventLoopEffect;
    });
  const workerLoop = Queue.takeBetween(queue, 1, CAPTURE_BATCH_SIZE).pipe(
    Effect.flatMap(runBatch),
    Effect.forever,
    Effect.catchCause(() => Effect.void),
  );
  const ambientScope = yield* Effect.serviceOption(Scope.Scope);
  const worker = Option.isSome(ambientScope)
    ? yield* Effect.forkIn(workerLoop, ambientScope.value)
    : yield* Effect.forkDetach(workerLoop);

  const flush: Effect.Effect<void> = Effect.suspend(() =>
    closed
      ? Effect.void
      : Effect.gen(function* () {
          const done = yield* Deferred.make<void>();
          const offered = yield* Queue.offer(queue, { kind: "barrier", done }).pipe(
            Effect.catchCause(() => Effect.succeed(false)),
          );
          if (offered) yield* Deferred.await(done);
        }),
  );

  const close: Effect.Effect<void> = Effect.suspend(() => {
    if (closeStarted) return Deferred.await(closeStarted);
    return Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      closeStarted = done;
      yield* flush.pipe(
        Effect.andThen(Effect.sync(() => void (closed = true))),
        Effect.andThen(Queue.end(queue)),
        Effect.andThen(Fiber.await(worker)),
        Effect.andThen(Effect.sync(() => db.close())),
        Effect.catchCause(() => Effect.sync(() => db.close())),
        Effect.ensuring(Deferred.succeed(done, undefined)),
      );
    });
  });

  const keepReadSet = Effect.fn("Recording.keepReadSet")(function* (record: InputReadSetRecord) {
    const encoded = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(readSetRecordSchema))(
      record,
    ).pipe(Effect.mapError(() => refuse("input", "Read-set metadata is not encodable", 400)));
    if (record.identity.build !== identity.build || record.identity.catalog !== identity.catalog) {
      return yield* refuse("mismatch", "Read-set metadata names another build");
    }
    const stamp = new Date(clock.currentTimeMillisUnsafe()).toISOString();
    const encodedBytes = Buffer.byteLength(encoded, "utf8");
    const rowId = `recording:read-set:${record.id}`;
    yield* runTx((tx) => {
      const existing = metaById(tx, rowId);
      const stats = readStats(tx);
      const nextBytes =
        stats.usedBytes - (existing ? Buffer.byteLength(existing, "utf8") : 0) + encodedBytes;
      if (nextBytes > bounds.maxBytes) {
        throw refuse("full", `Recording is full; read set ${record.id} was not kept`, 507);
      }
      upsertReading(tx, {
        id: rowId,
        kind: "recording-read-set",
        scopeKey: record.id,
        stamp,
        metadataJson: encoded,
      });
      writeStats(tx, { ...stats, usedBytes: nextBytes }, stamp);
    });
  });

  const writer: RecordingWriter = {
    ...reader,
    points: {
      ...reader.points,
      keep: Effect.fn("Recording.keepPoint")(function* (point: RecordingPoint) {
        const encoded = yield* Schema.encodeUnknownEffect(
          Schema.fromJsonString(recordingPointSchema),
        )(point).pipe(
          Effect.mapError(() => refuse("input", "Point metadata is not encodable", 400)),
        );
        if (
          point.identity.build !== identity.build ||
          point.identity.catalog !== identity.catalog
        ) {
          return yield* refuse("mismatch", "Point belongs to another build or catalog");
        }
        const stamp = new Date(clock.currentTimeMillisUnsafe()).toISOString();
        const encodedBytes = Buffer.byteLength(encoded, "utf8");
        const rowId = `recording:point:${point.id}`;
        yield* runTx((tx) => {
          if (hasReading(tx, rowId)) throw refuse("point", "Point already exists");
          const stats = readStats(tx);
          const nextBytes = stats.usedBytes + encodedBytes;
          if (nextBytes > bounds.maxBytes || stats.pointCount >= bounds.maxTakings) {
            throw refuse("full", "Recording is full; point was not kept", 507);
          }
          upsertReading(tx, {
            id: rowId,
            kind: "recording-point",
            scopeKey: point.id,
            stamp,
            metadataJson: encoded,
          });
          writeStats(
            tx,
            { ...stats, usedBytes: nextBytes, pointCount: stats.pointCount + 1 },
            stamp,
          );
        });
      }),
    },
    readSets: { ...reader.readSets, keep: keepReadSet },
    get truncation() {
      return truncated;
    },
    capture: {
      begin: () => (truncated ? null : ++attempts),
      truncated: () => truncated,
      stop: stopCapture,
    },
    enqueue: (job) =>
      Effect.suspend(() => {
        if (closed || truncated) return Effect.void;
        if (Queue.offerUnsafe(queue, { kind: "job", job })) return Effect.void;
        return stopCapture(job.at, "backlog", job);
      }),
    flush,
    close,
    append: Effect.fn("Recording.append")(function* (input: TakingInput, outcome: Outcome) {
      const item = prepareTaking(input, outcome);
      if (item.holds) {
        const precheck = yield* Effect.try({
          try: () => ({ existingObs: hasReading(db.db, item.obsId), stats: readStats(db.db) }),
          catch: toInvalidRead,
        });
        if (!precheck.existingObs) {
          const blobBytes = Buffer.byteLength(item.bytes, "utf8");
          if (
            precheck.stats.takingCount >= bounds.maxTakings ||
            precheck.stats.usedBytes + item.takingBytes + 2 + blobBytes > bounds.maxBytes
          ) {
            return yield* refuse("full", "Recording is full; this taking was not kept", 507);
          }
          item.put = yield* Effect.tryPromise({
            try: () => cas.putBytesAsync(Buffer.from(item.bytes, "utf8"), { sync: false }),
            catch: toInvalidRead,
          });
        }
      }
      yield* runTx((tx) => {
        const next = insertTakingTx(tx, readStats(tx), item);
        if (!next) throw refuse("full", "Recording is full; this taking was not kept", 507);
        writeStats(tx, next, item.stamp);
      });
      return item.taking;
    }),
  };

  if (Option.isSome(ambientScope)) {
    yield* Scope.addFinalizer(ambientScope.value, close);
  } else {
    dbFinalizer.register(writer, db);
  }
  return writer;
});
