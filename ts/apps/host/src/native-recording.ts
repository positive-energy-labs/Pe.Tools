import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Clock, Effect, Schema } from "effect";
import {
  recordingPointIdSchema,
  recordingPointSchema,
  truncationSchema,
  type RecordingPoint,
} from "@pe/agent-contracts";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import type { StateDirectory } from "@pe/host-contracts/kinds";
import { createCasStore } from "@pe/host-internal/cas";
import { inputIdentity } from "@pe/host-internal/input-occurrence";
import {
  FORMAT,
  readSetIdName,
  readSetRecordSchema,
  refuse,
  takingSchema,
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
  openCacheDbSync,
  recordBlobRow,
  type OpenedSqliteDatabase,
} from "@pe/host-internal/sqlite";

export interface RecordingBounds {
  readonly maxBytes: number;
  readonly maxTakings: number;
}

/** The generated native catalog a bundle was recorded against; any contract change is a new bundle. */
export const nativeCatalogIdentity = () =>
  createHash("sha256").update(JSON.stringify(hostOpCatalog)).digest("hex");

const manifestSchema = Schema.Struct({
  version: Schema.Literal(FORMAT),
  build: Schema.String,
  catalog: Schema.String,
});

const decodeTakingSync = Schema.decodeUnknownSync(Schema.fromJsonString(takingSchema));
const decodeReadSetSync = Schema.decodeUnknownSync(Schema.fromJsonString(readSetRecordSchema));
const decodePointSync = Schema.decodeUnknownSync(Schema.fromJsonString(recordingPointSchema));

const observationSha = (kind: string, outputVersion: string, bytes: string) =>
  createHash("sha256").update(`${kind}\n${outputVersion}\n${bytes}`).digest("hex");

const observationOf = (taking: Taking) =>
  taking.outcome.kind === "answered" || taking.outcome.kind === "observed"
    ? taking.outcome.observation
    : null;

const withDb = <A>(dbPath: string, fn: (db: OpenedSqliteDatabase) => A): A => {
  const db = openCacheDbSync(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};

const computeUsedBytes = (db: OpenedSqliteDatabase): number => {
  const metaRow = db.raw
    .prepare(
      `SELECT COALESCE(SUM(LENGTH(CAST(metadata_json AS BLOB))), 0) AS bytes
       FROM reading WHERE kind LIKE 'recording-%'`,
    )
    .get() as { readonly bytes: number };
  const blobRow = db.raw
    .prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM blob WHERE kind = 'recording-blob'`)
    .get() as { readonly bytes: number };
  return Number(metaRow.bytes) + Number(blobRow.bytes);
};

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

const readBundleState = (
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
  } catch (error) {
    if (!writable) throw refuse("tamper", "Recording database is damaged");
    for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
    try {
      db = openCacheDbSync(dbPath);
    } catch (retryError) {
      throw refuse("io", String(retryError), 500);
    }
    void error;
  }

  try {
    const stamp = new Date().toISOString();
    const manifestRow = db.raw
      .prepare(`SELECT metadata_json FROM reading WHERE id = 'recording:manifest'`)
      .get() as { readonly metadata_json: string } | undefined;

    if (!manifestRow) {
      if (!writable) throw refuse("missing", `No recording bundle at ${dir}`, 404);
      const manifest = { version: FORMAT, ...identity };
      db.raw
        .prepare(
          `INSERT INTO reading (id, kind, scope_key, state, captured_at, completed_at, metadata_json)
           VALUES ('recording:manifest', 'recording-manifest', 'bundle', 'ready', ?, ?, ?)`,
        )
        .run(stamp, stamp, JSON.stringify(manifest));
    } else {
      let versionField: unknown;
      let parsedManifest: { version: typeof FORMAT; build: string; catalog: string } | null = null;
      try {
        const rawObj = JSON.parse(manifestRow.metadata_json) as { readonly version?: unknown };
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
        db.raw.exec("BEGIN IMMEDIATE");
        try {
          db.raw.prepare(`DELETE FROM reading WHERE kind LIKE 'recording-%'`).run();
          db.raw.prepare(`DELETE FROM blob WHERE kind = 'recording-blob'`).run();
          db.raw
            .prepare(
              `INSERT INTO reading (id, kind, scope_key, state, captured_at, completed_at, metadata_json)
               VALUES ('recording:manifest', 'recording-manifest', 'bundle', 'ready', ?, ?, ?)`,
            )
            .run(stamp, stamp, JSON.stringify({ version: FORMAT, ...identity }));
          db.raw.exec("COMMIT");
        } catch (err) {
          db.raw.exec("ROLLBACK");
          throw err;
        }
      }
    }

    const takingRows = db.raw
      .prepare(
        `SELECT id, metadata_json FROM reading WHERE kind = 'recording-taking' ORDER BY rowid ASC`,
      )
      .all() as { readonly id: string; readonly metadata_json: string }[];
    const takings: Taking[] = [];
    for (const row of takingRows) {
      try {
        takings.push(decodeTakingSync(row.metadata_json));
      } catch {
        if (!writable) throw refuse("tamper", "Recording takings are damaged");
      }
    }

    const setRows = db.raw
      .prepare(`SELECT scope_key FROM reading WHERE kind = 'recording-read-set' ORDER BY rowid ASC`)
      .all() as { readonly scope_key: string }[];
    const sets: string[] = [];
    for (const row of setRows) {
      try {
        sets.push(Schema.decodeUnknownSync(readSetIdName)(row.scope_key));
      } catch {
        if (!writable) throw refuse("tamper", `Read-set id ${row.scope_key} is not host minted`);
      }
    }

    const pointRows = db.raw
      .prepare(`SELECT scope_key FROM reading WHERE kind = 'recording-point' ORDER BY rowid ASC`)
      .all() as { readonly scope_key: string }[];
    if (pointRows.length > bounds.maxTakings) {
      throw refuse("full", "Recording has too many point metadata files", 507);
    }
    const points: string[] = [];
    for (const row of pointRows) {
      try {
        points.push(Schema.decodeUnknownSync(recordingPointIdSchema)(row.scope_key));
      } catch {
        if (!writable) throw refuse("tamper", `Point id ${row.scope_key} is not host minted`);
      }
    }

    const used = computeUsedBytes(db);
    if (used > bounds.maxBytes || takings.length > bounds.maxTakings) {
      throw refuse("full", "Recording exceeds its bounds", 507);
    }

    const truncRow = db.raw
      .prepare(`SELECT metadata_json FROM reading WHERE id = 'recording:truncation'`)
      .get() as { readonly metadata_json: string } | undefined;
    let truncation: RecordingReader["truncation"] = null;
    if (truncRow) {
      try {
        truncation = truncationSchema.parse(JSON.parse(truncRow.metadata_json));
      } catch {
        if (!writable) throw refuse("tamper", "Recording truncation marker is damaged");
      }
    }

    return { dbPath, cas, takings, sets, points, truncation, used };
  } finally {
    db.close();
  }
};

const makeReader = (
  dbPath: string,
  cas: ReturnType<typeof createCasStore>,
  identity: RecordingIdentity,
  takings: Taking[],
  sets: string[],
  points: string[],
  truncation: RecordingReader["truncation"],
  writable: boolean,
): RecordingReader => {
  const sameIdentity = (found: RecordingIdentity) =>
    found.build === identity.build && found.catalog === identity.catalog;

  return {
    identity,
    takingCursor: () => takings.length,
    takingAt: (cursor) => takings[cursor],
    points: {
      ids: () => points.slice(),
      get: Effect.fn("Recording.point")(function* (id: string) {
        const name = yield* Schema.decodeUnknownEffect(recordingPointIdSchema)(id).pipe(
          Effect.mapError(() => refuse("point", "Point id is not host minted")),
        );
        const row = yield* Effect.try({
          try: () =>
            withDb(
              dbPath,
              (db) =>
                db.raw
                  .prepare(`SELECT metadata_json FROM reading WHERE id = ?`)
                  .get(`recording:point:${name}`) as { readonly metadata_json: string } | undefined,
            ),
          catch: (error) => refuse("io", String(error), 500),
        });
        if (!row) return yield* refuse("point", "No such recording point");
        let point: RecordingPoint;
        try {
          point = decodePointSync(row.metadata_json);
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
      takings.filter((taking) => inputIdentity(taking.input) === wanted),
    taking: (id: string) => takings.find((taking) => taking.id === id),
    observation: Effect.fn("Recording.observation")(function* (taking: Taking) {
      const obsSha = observationOf(taking);
      if (obsSha === null) return yield* refuse("miss", "This taking holds no observation");
      const row = yield* Effect.try({
        try: () =>
          withDb(
            dbPath,
            (db) =>
              db.raw
                .prepare(`SELECT blob_sha FROM reading WHERE id = ?`)
                .get(`recording:obs:${obsSha}`) as { readonly blob_sha: string | null } | undefined,
          ),
        catch: (error) => refuse("io", String(error), 500),
      });
      if (!row?.blob_sha) {
        return yield* refuse(
          writable ? "miss" : "tamper",
          writable ? "No such observation" : `Observation ${obsSha} is missing`,
        );
      }
      let bytes: Buffer | null;
      try {
        bytes = cas.getBytes(row.blob_sha, { verify: true });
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
    coverage: () => [
      ...new Set(
        takings.flatMap((taking) =>
          taking.input.kind === "publication" ? [] : [taking.input.kind],
        ),
      ),
    ],
    truncation,
    readSets: {
      ids: () => sets.slice(),
      get: Effect.fn("Recording.readSet")(function* (id: string) {
        const name = yield* Schema.decodeUnknownEffect(readSetIdName)(id).pipe(
          Effect.mapError(() => refuse("context", "Read-set id is not host minted")),
        );
        const row = yield* Effect.try({
          try: () =>
            withDb(
              dbPath,
              (db) =>
                db.raw
                  .prepare(`SELECT metadata_json FROM reading WHERE id = ?`)
                  .get(`recording:read-set:${name}`) as
                  | { readonly metadata_json: string }
                  | undefined,
            ),
          catch: (error) => refuse("io", String(error), 500),
        });
        if (!row) return yield* refuse("context", `No read set ${name} in this recording`);
        let record: InputReadSetRecord;
        try {
          record = decodeReadSetSync(row.metadata_json);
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
          const taking = takings.find((candidate) => candidate.id === entry.takingId);
          if (
            !taking ||
            inputIdentity(taking.input) !== inputIdentity(entry.input) ||
            taking.scope !== entry.scope
          ) {
            return yield* refuse("mismatch", `Read set ${name} links a taking of another input`);
          }
        }
        for (const takingId of Object.values(record.takingLinks)) {
          if (!takings.some((candidate) => candidate.id === takingId)) {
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
  Effect.try({
    try: () => {
      const state = readBundleState(dir, identity, bounds, false);
      return makeReader(
        state.dbPath,
        state.cas,
        identity,
        state.takings,
        state.sets,
        state.points,
        state.truncation,
        false,
      );
    },
    catch: (error) =>
      error && typeof error === "object" && "_tag" in error
        ? (error as InvalidRead)
        : refuse("io", String(error), 500),
  });

/** Opens or creates a `cache.db` + CAS recording bundle for live capture. */
export const openRecordingWriter = Effect.fn("Recording.writer")(function* (
  storage: StateDirectory,
  identity: RecordingIdentity,
  bounds: RecordingBounds,
) {
  const dir = storage.path;
  const state = yield* Effect.try({
    try: () => readBundleState(dir, identity, bounds, true),
    catch: (error) =>
      error && typeof error === "object" && "_tag" in error
        ? (error as InvalidRead)
        : refuse("io", String(error), 500),
  });
  const { dbPath, cas, takings, sets, points } = state;
  let attempts = 0;
  let truncated = state.truncation;
  const clock = yield* Clock.Clock;
  const reader = makeReader(dbPath, cas, identity, takings, sets, points, truncated, true);

  const runTx = <A>(fn: (db: OpenedSqliteDatabase) => A): Effect.Effect<A, InvalidRead> =>
    Effect.try({
      try: () =>
        withDb(dbPath, (db) => {
          db.raw.exec("BEGIN IMMEDIATE");
          try {
            const result = fn(db);
            db.raw.exec("COMMIT");
            return result;
          } catch (error) {
            try {
              db.raw.exec("ROLLBACK");
            } catch {
              // Preserve primary error.
            }
            throw error;
          }
        }),
      catch: (error) =>
        error && typeof error === "object" && "_tag" in error
          ? (error as InvalidRead)
          : refuse("io", String(error), 500),
    });

  const keepReadSet = Effect.fn("Recording.keepReadSet")(function* (record: InputReadSetRecord) {
    const encoded = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(readSetRecordSchema))(
      record,
    ).pipe(Effect.mapError(() => refuse("input", "Read-set metadata is not encodable", 400)));
    if (record.identity.build !== identity.build || record.identity.catalog !== identity.catalog) {
      return yield* refuse("mismatch", "Read-set metadata names another build");
    }
    const stamp = new Date(clock.currentTimeMillisUnsafe()).toISOString();
    yield* runTx((db) => {
      const existing = db.raw
        .prepare(`SELECT LENGTH(CAST(metadata_json AS BLOB)) AS bytes FROM reading WHERE id = ?`)
        .get(`recording:read-set:${record.id}`) as { readonly bytes: number } | undefined;
      const used = computeUsedBytes(db);
      if (used - Number(existing?.bytes ?? 0) + Buffer.byteLength(encoded) > bounds.maxBytes) {
        throw refuse("full", `Recording is full; read set ${record.id} was not kept`, 507);
      }
      db.raw
        .prepare(
          `INSERT INTO reading (id, kind, scope_key, state, captured_at, completed_at, metadata_json)
           VALUES (?, 'recording-read-set', ?, 'ready', ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET completed_at = excluded.completed_at, metadata_json = excluded.metadata_json`,
        )
        .run(`recording:read-set:${record.id}`, record.id, stamp, stamp, encoded);
    });
    if (!sets.includes(record.id)) sets.push(record.id);
  });

  return {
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
        yield* runTx((db) => {
          const exists = db.raw
            .prepare(`SELECT 1 FROM reading WHERE id = ?`)
            .get(`recording:point:${point.id}`);
          if (exists) throw refuse("point", "Point already exists");
          const pointCount = (
            db.raw
              .prepare(`SELECT COUNT(*) AS count FROM reading WHERE kind = 'recording-point'`)
              .get() as { readonly count: number }
          ).count;
          const used = computeUsedBytes(db);
          if (
            used + Buffer.byteLength(encoded) > bounds.maxBytes ||
            pointCount >= bounds.maxTakings
          ) {
            throw refuse("full", "Recording is full; point was not kept", 507);
          }
          db.raw
            .prepare(
              `INSERT INTO reading (id, kind, scope_key, state, captured_at, completed_at, metadata_json)
               VALUES (?, 'recording-point', ?, 'ready', ?, ?, ?)`,
            )
            .run(`recording:point:${point.id}`, point.id, stamp, stamp, encoded);
        });
        points.push(point.id);
      }),
    },
    readSets: { ...reader.readSets, keep: keepReadSet },
    get truncation() {
      return truncated;
    },
    capture: {
      begin: () => (truncated ? null : ++attempts),
      truncated: () => truncated,
      stop: (at, reason, source) =>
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
          return runTx((db) => {
            const existing = db.raw
              .prepare(`SELECT metadata_json FROM reading WHERE id = 'recording:truncation'`)
              .get() as { readonly metadata_json: string } | undefined;
            if (existing) {
              try {
                const parsed = truncationSchema.safeParse(JSON.parse(existing.metadata_json));
                if (parsed.success) {
                  truncated = parsed.data;
                  return;
                }
              } catch {
                // Rejected truncation row is replaced by an explicit stop.
              }
            }
            db.raw
              .prepare(
                `INSERT INTO reading (id, kind, scope_key, state, captured_at, completed_at, metadata_json)
                 VALUES ('recording:truncation', 'recording-truncation', 'bundle', 'ready', ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET completed_at = excluded.completed_at, metadata_json = excluded.metadata_json`,
              )
              .run(stamp, stamp, JSON.stringify(marker));
          }).pipe(Effect.orElseSucceed(() => undefined));
        }),
    },
    append: Effect.fn("Recording.append")(function* (input: TakingInput, outcome: Outcome) {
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

      yield* runTx((db) => {
        const takingCount = (
          db.raw
            .prepare(`SELECT COUNT(*) AS count FROM reading WHERE kind = 'recording-taking'`)
            .get() as { readonly count: number }
        ).count;
        const used = computeUsedBytes(db);
        const alreadyStored = holds
          ? Boolean(
              db.raw.prepare(`SELECT 1 FROM reading WHERE id = ?`).get(`recording:obs:${obsSha}`),
            )
          : true;
        const blobBytes = holds && !alreadyStored ? Buffer.byteLength(bytes, "utf8") : 0;
        if (
          takingCount >= bounds.maxTakings ||
          used + Buffer.byteLength(takingJson, "utf8") + blobBytes > bounds.maxBytes
        ) {
          throw refuse("full", "Recording is full; this taking was not kept", 507);
        }
        if (holds) {
          const put = cas.putBytes(Buffer.from(bytes, "utf8"));
          recordBlobRow(db.raw, put.sha256, "recording-blob", put.sizeBytes, at);
          db.raw
            .prepare(
              `INSERT INTO reading (id, kind, scope_key, blob_sha, state, captured_at, completed_at, metadata_json)
               VALUES (?, 'recording-obs', ?, ?, 'ready', ?, ?, '{}')
               ON CONFLICT(id) DO NOTHING`,
            )
            .run(`recording:obs:${obsSha}`, obsSha, put.sha256, stamp, stamp);
        }
        db.raw
          .prepare(
            `INSERT INTO reading (id, kind, scope_key, state, captured_at, completed_at, metadata_json)
             VALUES (?, 'recording-taking', ?, 'ready', ?, ?, ?)`,
          )
          .run(`recording:taking:${taking.id}`, taking.scope, stamp, stamp, takingJson);

        // Sync in-memory snapshot with committed DB state for cross-writer visibility.
        const freshRows = db.raw
          .prepare(
            `SELECT metadata_json FROM reading WHERE kind = 'recording-taking' ORDER BY rowid ASC`,
          )
          .all() as { readonly metadata_json: string }[];
        takings.length = 0;
        for (const row of freshRows) takings.push(decodeTakingSync(row.metadata_json));
      });
      return taking;
    }),
  } satisfies RecordingWriter;
});
