import { drizzle } from "drizzle-orm/node-sqlite";
import { Deferred, Effect, Layer, Option, PubSub, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { cacheDbSchema } from "../../host-internal/src/sqlite/cache-db.schema.ts";
import { kv, peDbSchema } from "../../host-internal/src/sqlite/pe-db.schema.ts";
import { schemaDdl } from "../../host-internal/src/sqlite/schema-ddl.ts";
import {
  AuthorityDb,
  BlobError,
  BlobStore,
  CacheDb,
  ContentError,
  ContentStore,
  CredentialError,
  Credentials,
  DbError,
  HostConfig,
  HostContributions,
  PagePreviewCapturer,
  PrincipalVerifier,
  RevitTransport,
  RhvacRunner,
  sha256Hex,
  TransportLost,
  type AuthorityFence,
  type BlobRef,
  type ContentAddress,
  type ContentEntry,
  type CoreDb,
  type Expect,
  type HomeRef,
  type HomeTier,
  type HostLane,
  type RevitRoster,
  type RevitSessionRef,
  type RunLifecycle,
  type Sha256,
  type Sync,
  type Verified,
  type WireRequest,
} from "../src/index.ts";

/* ── Real pe.db / cache.db DDL (same schemas & triggers as desktop) ──────────────────────── */

const PE_DB_TRIGGER_SQL = `
CREATE TRIGGER op_attempt_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON op_attempt
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NOT OLD.dispatched_ms
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_dispatch_sticky: a dispatched attempt keeps its dispatch time');
END;

CREATE TRIGGER command_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON command
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NULL
BEGIN
  SELECT RAISE(ABORT, 'command_dispatch_sticky: a dispatched command stays dispatched');
END;

CREATE TRIGGER op_attempt_native_cancelled_evidence_insert
BEFORE INSERT ON op_attempt
WHEN NEW.kind = 'native'
  AND NEW.state = 'cancelled'
  AND NEW.dispatched_ms IS NOT NULL
  AND NEW.evidence_sha IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM op_attempt
    WHERE command_id = NEW.command_id
      AND id = NEW.id
      AND state = 'cancelled'
      AND evidence_sha IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_native_cancelled_evidence: a dispatched cancelled native outcome requires evidence');
END;

CREATE TRIGGER op_attempt_native_cancelled_evidence_update
BEFORE UPDATE ON op_attempt
WHEN NEW.kind = 'native'
  AND NEW.state = 'cancelled'
  AND NEW.dispatched_ms IS NOT NULL
  AND NEW.evidence_sha IS NULL
  AND NOT (OLD.state = 'cancelled' AND OLD.evidence_sha IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_native_cancelled_evidence: a dispatched cancelled native outcome requires evidence');
END;

CREATE TRIGGER op_attempt_outcome_immutable
BEFORE UPDATE ON op_attempt
WHEN OLD.kind = 'native'
  AND OLD.state IN ('succeeded', 'failed', 'cancelled')
  AND OLD.evidence_sha IS NOT NULL
  AND (NEW.state IS NOT OLD.state OR NEW.evidence_sha IS NOT OLD.evidence_sha)
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_outcome_immutable: a settled native outcome is final');
END;
`;

const PE_DB_DDL =
  schemaDdl(peDbSchema, { strict: true, withoutRowId: [kv] }) + "\n" + PE_DB_TRIGGER_SQL;
const CACHE_DB_DDL = schemaDdl(cacheDbSchema);

export { cacheDbSchema, peDbSchema };

/* ── SQLite error classification ─────────────────────────────────────────────────────────── */

interface RawSqliteHandle {
  exec(sql: string): void;
  close(): void;
}

interface SqliteCauseLike {
  readonly code?: unknown;
  readonly errcode?: unknown;
  readonly message?: unknown;
  readonly cause?: unknown;
}

const asCauseRecord = (value: unknown): SqliteCauseLike | null =>
  typeof value === "object" && value !== null ? (value as SqliteCauseLike) : null;

function findSqliteCause(error: unknown): SqliteCauseLike | null {
  const visited = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth++) {
    if (visited.has(current)) break;
    visited.add(current);
    const rec = asCauseRecord(current);
    if (!rec) break;
    if (
      typeof rec.errcode === "number" ||
      rec.code === "ERR_SQLITE_ERROR" ||
      (typeof rec.code === "string" && rec.code.startsWith("SQLITE_")) ||
      (rec.code === "ERR_INVALID_STATE" &&
        typeof rec.message === "string" &&
        /database is not open|closed/i.test(rec.message))
    ) {
      return rec;
    }
    current = rec.cause;
  }
  return null;
}

function classifySqliteCode(
  rec: SqliteCauseLike,
): "busy" | "constraint" | "corrupt" | "closed" | "unknown" {
  const errcode = typeof rec.errcode === "number" ? rec.errcode : null;
  const code = typeof rec.code === "string" ? rec.code : "";
  const message = typeof rec.message === "string" ? rec.message : "";
  if (errcode === 5 || errcode === 6 || code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
    return "busy";
  }
  if (
    code === "SQLITE_CLOSED" ||
    (code === "ERR_INVALID_STATE" && /database is not open|closed/i.test(message))
  ) {
    return "closed";
  }
  if (errcode === 11 || errcode === 26 || code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") {
    return "corrupt";
  }
  if (
    errcode === 19 ||
    (errcode !== null && (errcode & 0xff) === 19) ||
    code.startsWith("SQLITE_CONSTRAINT") ||
    /constraint failed|op_attempt_|command_dispatch_sticky/i.test(message)
  ) {
    return "constraint";
  }
  return "unknown";
}

function runInMemoryDb<A>(
  dbKind: "authority" | "cache",
  label: string,
  isClosed: () => boolean,
  run: () => A,
): Effect.Effect<A, DbError> {
  return Effect.suspend(() => {
    if (isClosed()) {
      return Effect.fail(new DbError({ db: dbKind, label, code: "closed" }));
    }
    try {
      const value = run();
      if (value instanceof Promise) {
        return Effect.die(new TypeError(`${dbKind}.db callback "${label}" must be synchronous`));
      }
      return Effect.succeed(value);
    } catch (error) {
      const sqliteCause = findSqliteCause(error);
      if (sqliteCause) {
        return Effect.fail(
          new DbError({
            db: dbKind,
            label,
            code: classifySqliteCode(sqliteCause),
            cause: error,
          }),
        );
      }
      return Effect.die(error);
    }
  });
}

/* ── Content path validation ─────────────────────────────────────────────────────────────── */

type ContentOp = "homes" | "locate" | "read" | "list" | "write" | "remove";

function validateRelPath(
  op: ContentOp,
  relPath: string,
  allowEmpty: boolean,
): Effect.Effect<string, ContentError> {
  if (relPath === "") {
    return allowEmpty
      ? Effect.succeed("")
      : Effect.fail(new ContentError({ op, code: "invalid-path" }));
  }
  if (
    relPath.includes("\\") ||
    relPath.includes("\0") ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    /^[A-Za-z]:/.test(relPath) ||
    relPath !== relPath.normalize("NFC")
  ) {
    return Effect.fail(new ContentError({ op, code: "invalid-path" }));
  }
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return Effect.fail(new ContentError({ op, code: "invalid-path" }));
    }
  }
  return Effect.succeed(relPath);
}

/* ── FakeRevitTransport types & op simulation ────────────────────────────────────────────── */

interface FakeOpRecord {
  readonly requestId: string;
  readonly key: string;
  readonly body: unknown;
  verdict: "running" | "ok" | "failed" | "cancelled";
  result?: unknown;
  detail?: string;
}

interface FakeRevitControls {
  readonly setRoster: (roster: RevitRoster) => Effect.Effect<void>;
  readonly addSession: (session: RevitSessionRef) => Effect.Effect<void>;
  /** Install a gate that holds `POST /op/run` for `requestId` until the Deferred completes. */
  readonly holdOp: (requestId: string) => Effect.Effect<{
    readonly started: Deferred.Deferred<void>;
    readonly release: (outcome?: {
      verdict?: "ok" | "failed";
      result?: unknown;
    }) => Effect.Effect<void>;
  }>;
  /** Inject a one-shot `TransportLost` failure on the next `exchange` for `sessionId`. */
  readonly failNextExchange: (
    sessionId: string,
    sent: "not-sent" | "uncertain",
    options?: { readonly admitBeforeFail?: boolean },
  ) => void;
  /** Inspect admitted ops on a session (proves dedupe / execution count). */
  readonly executionCount: (sessionId: string, requestId: string) => number;
  /** Publish one JSON text event onto a session's SSE stream. */
  readonly pushEvent: (sessionId: string, jsonText: string) => Effect.Effect<void>;
  /** End a session's SSE stream cleanly (must surface as `TransportLost`). */
  readonly endEvents: (sessionId: string) => Effect.Effect<void>;
}

export interface InMemoryHostControls {
  readonly authority: {
    readonly setFence: (fence: AuthorityFence) => Effect.Effect<void>;
  };
  readonly blobs: {
    /** Overwrite stored bytes under `sha256` with mismatched bytes to test corruption detection. */
    readonly corrupt: (sha256: Sha256, bytes: Uint8Array) => void;
  };
  readonly content: {
    readonly registerPointer: (
      pointer: string,
      options?: { readonly label?: string; readonly writable?: boolean },
    ) => HomeRef;
    readonly emitChange: (address: ContentAddress) => Effect.Effect<void>;
  };
  readonly revit: FakeRevitControls;
  readonly principal: {
    readonly setVerifier: (
      fn: (request: Request, via: "local" | "tailnet" | "lan" | "remote") => Verified,
    ) => void;
    readonly emitRun: (event: RunLifecycle) => Effect.Effect<void>;
  };
  readonly credentials: {
    readonly setSlot: (
      slot: string,
      entry: { readonly header: string; readonly value: string; readonly expired?: boolean } | null,
    ) => void;
  };
}

export interface InMemoryTestLayerOptions {
  readonly serviceName?: string;
  readonly lane?: HostLane;
  readonly buildStamp?: string | null;
  readonly revit?: boolean;
  readonly initialHomes?: ReadonlyArray<{
    readonly tier: HomeTier;
    readonly label: string;
    readonly writable?: boolean;
  }>;
}

export type InMemoryHostServices =
  | AuthorityDb
  | CacheDb
  | BlobStore
  | ContentStore
  | RevitTransport
  | PrincipalVerifier
  | Credentials
  | HostConfig
  | HostContributions
  | PagePreviewCapturer
  | RhvacRunner;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Create one completely isolated in-memory host instance Layer + test controls.
 * Zero module-level mutable state is shared between two calls to `createInMemoryTestLayer`.
 */
export function createInMemoryTestLayer(options: InMemoryTestLayerOptions = {}): {
  readonly layer: Layer.Layer<InMemoryHostServices>;
  readonly layerWithClock: Layer.Layer<InMemoryHostServices | TestClock.TestClock>;
  readonly controls: InMemoryHostControls;
} {
  /* ── 1. AuthorityDb (real :memory: Drizzle SQLite + pe.db DDL + triggers) ── */
  let fenceRef: Ref.Ref<AuthorityFence> | undefined;
  let initialFence: AuthorityFence = { open: true, discardedAt: null };

  const authorityLayer = Layer.effect(
    AuthorityDb,
    Effect.gen(function* () {
      const incarnation = crypto.randomUUID();
      const ref = yield* Ref.make<AuthorityFence>(initialFence);
      fenceRef = ref;
      let closed = false;
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const instance = drizzle(":memory:");
          const raw = instance.$client as unknown as RawSqliteHandle;
          raw.exec("PRAGMA foreign_keys = ON;");
          raw.exec(PE_DB_DDL);
          return instance;
        }),
        (instance) =>
          Effect.sync(() => {
            if (!closed) {
              closed = true;
              (instance.$client as unknown as RawSqliteHandle).close();
            }
          }),
      );

      const read = <A>(f: (d: CoreDb) => Sync<A>) =>
        runInMemoryDb(
          "authority",
          "read",
          () => closed,
          () => f(db),
        );

      const tx = <A>(label: string, f: (t: CoreDb) => Sync<A>) =>
        runInMemoryDb(
          "authority",
          label,
          () => closed,
          () => {
            let result!: A;
            db.transaction(
              (txDb) => {
                result = f(txDb);
                if (result instanceof Promise) {
                  throw new TypeError(`authority.db tx "${label}" must be synchronous`);
                }
              },
              { behavior: "immediate" },
            );
            return result;
          },
        );

      return AuthorityDb.of({
        incarnation,
        fence: Ref.get(ref),
        read,
        tx,
      });
    }),
  );

  /* ── 2. CacheDb (real :memory: Drizzle SQLite + cache.db DDL) ── */
  const cacheLayer = Layer.effect(
    CacheDb,
    Effect.gen(function* () {
      let closed = false;
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const instance = drizzle(":memory:");
          const raw = instance.$client as unknown as RawSqliteHandle;
          raw.exec("PRAGMA foreign_keys = ON;");
          raw.exec(CACHE_DB_DDL);
          return instance;
        }),
        (instance) =>
          Effect.sync(() => {
            if (!closed) {
              closed = true;
              (instance.$client as unknown as RawSqliteHandle).close();
            }
          }),
      );

      const read = <A>(f: (d: CoreDb) => Sync<A>) =>
        runInMemoryDb(
          "cache",
          "read",
          () => closed,
          () => f(db),
        );

      const tx = <A>(label: string, f: (t: CoreDb) => Sync<A>) =>
        runInMemoryDb(
          "cache",
          label,
          () => closed,
          () => {
            let result!: A;
            db.transaction(
              (txDb) => {
                result = f(txDb);
                if (result instanceof Promise) {
                  throw new TypeError(`cache.db tx "${label}" must be synchronous`);
                }
              },
              { behavior: "immediate" },
            );
            return result;
          },
        );

      return CacheDb.of({ read, tx });
    }),
  );

  /* ── 3. MemBlobStore ── */
  const blobMap = new Map<Sha256, Uint8Array>();

  const blobLayer = Layer.sync(BlobStore, () =>
    BlobStore.of({
      put: (bytes) =>
        Effect.sync((): BlobRef => {
          const snapshot = new Uint8Array(bytes);
          const sha256 = sha256Hex(snapshot);
          if (!blobMap.has(sha256)) {
            blobMap.set(sha256, snapshot);
          }
          return { sha256, sizeBytes: snapshot.byteLength };
        }),
      get: (sha256) =>
        Effect.suspend(() => {
          const stored = blobMap.get(sha256);
          if (!stored) return Effect.succeed(Option.none<Uint8Array>());
          if (sha256Hex(stored) !== sha256) {
            return Effect.fail(new BlobError({ op: "get", sha256, code: "corrupt" }));
          }
          return Effect.succeed(Option.some(new Uint8Array(stored)));
        }),
      stat: (sha256) =>
        Effect.sync(() => {
          const stored = blobMap.get(sha256);
          return stored
            ? Option.some<BlobRef>({ sha256, sizeBytes: stored.byteLength })
            : Option.none<BlobRef>();
        }),
      stream: (sha256) =>
        Stream.unwrap(
          Effect.suspend(() => {
            const stored = blobMap.get(sha256);
            if (!stored) {
              return Effect.fail(new BlobError({ op: "stream", sha256, code: "unavailable" }));
            }
            if (sha256Hex(stored) !== sha256) {
              return Effect.fail(new BlobError({ op: "stream", sha256, code: "corrupt" }));
            }
            return Effect.succeed(Stream.make(new Uint8Array(stored)));
          }),
        ),
    }),
  );

  /* ── 4. MemContentStore ── */
  const instanceNonce = crypto.randomUUID();
  const homeRefs = new Map<string, HomeRef>();
  const homeFiles = new Map<string, Map<string, Uint8Array>>();
  const pointerToHome = new Map<string, HomeRef>();

  const mintHome = (tier: HomeTier, seed: string, label: string, writable = true): HomeRef => {
    const homeId = `home_${sha256Hex(`${instanceNonce}\0${tier}\0${seed}`).slice(0, 16)}`;
    const ref: HomeRef = { tier, homeId, label, writable };
    homeRefs.set(homeId, ref);
    if (!homeFiles.has(homeId)) homeFiles.set(homeId, new Map());
    return ref;
  };

  const configuredHomes = options.initialHomes ?? [
    { tier: "user" as const, label: "User", writable: true },
    { tier: "firm" as const, label: "Firm", writable: true },
  ];
  for (const h of configuredHomes) {
    mintHome(h.tier, h.label, h.label, h.writable ?? true);
  }

  let contentChangesPubSub: PubSub.PubSub<ContentAddress> | undefined;

  const contentLayer = Layer.effect(
    ContentStore,
    Effect.gen(function* () {
      const changesPubSub = yield* PubSub.sliding<ContentAddress>(256);
      contentChangesPubSub = changesPubSub;

      const lookupHome = (
        op: ContentOp,
        at: Pick<ContentAddress, "tier" | "homeId">,
      ): Effect.Effect<
        { readonly ref: HomeRef; readonly files: Map<string, Uint8Array> },
        ContentError
      > => {
        const ref = homeRefs.get(at.homeId);
        const files = homeFiles.get(at.homeId);
        if (!ref || !files || ref.tier !== at.tier) {
          return Effect.fail(new ContentError({ op, code: "home-unavailable" }));
        }
        return Effect.succeed({ ref, files });
      };

      const homes = Effect.sync((): ReadonlyArray<HomeRef> => [...homeRefs.values()]);

      const locate = (pointer: string) =>
        Effect.sync((): Option.Option<HomeRef> => {
          const existing = pointerToHome.get(pointer);
          return existing ? Option.some(existing) : Option.none();
        });

      const read = Effect.fn("MemContentStore.read")(function* (at: ContentAddress) {
        const relPath = yield* validateRelPath("read", at.relPath, false);
        const { files } = yield* lookupHome("read", at);
        const bytes = files.get(relPath);
        if (!bytes) return Option.none<BlobRef & { readonly bytes: Uint8Array }>();
        const copy = new Uint8Array(bytes);
        return Option.some({
          sha256: sha256Hex(copy),
          sizeBytes: copy.byteLength,
          bytes: copy,
        });
      });

      const list = Effect.fn("MemContentStore.list")(function* (under: ContentAddress) {
        const prefix = yield* validateRelPath("list", under.relPath, true);
        const { ref, files } = yield* lookupHome("list", under);
        const entries: ContentEntry[] = [];
        const matchPrefix = prefix === "" ? "" : `${prefix}/`;
        for (const [relPath, bytes] of files) {
          if (prefix === "" || relPath === prefix || relPath.startsWith(matchPrefix)) {
            entries.push({
              address: { tier: ref.tier, homeId: ref.homeId, relPath },
              sha256: sha256Hex(bytes),
              sizeBytes: bytes.byteLength,
            });
          }
        }
        entries.sort((a, b) => a.address.relPath.localeCompare(b.address.relPath));
        return entries;
      });

      const write = Effect.fn("MemContentStore.write")(function* (
        at: ContentAddress,
        bytes: Uint8Array,
        expect: Expect,
      ) {
        const relPath = yield* validateRelPath("write", at.relPath, false);
        const { ref, files } = yield* lookupHome("write", at);
        if (!ref.writable) {
          return yield* new ContentError({ op: "write", code: "denied" });
        }
        const prior = files.get(relPath);
        const priorSha256: Sha256 | null = prior ? sha256Hex(prior) : null;
        if (expect !== "any" && expect.priorSha256 !== priorSha256) {
          return yield* new ContentError({
            op: "write",
            code: "conflict",
            actualSha256: priorSha256,
          });
        }
        const snapshot = new Uint8Array(bytes);
        const sha256 = sha256Hex(snapshot);
        files.set(relPath, snapshot);
        yield* PubSub.publish(changesPubSub, { tier: ref.tier, homeId: ref.homeId, relPath });
        return { sha256, sizeBytes: snapshot.byteLength, priorSha256 };
      });

      const remove = Effect.fn("MemContentStore.remove")(function* (
        at: ContentAddress,
        expect: Expect,
      ) {
        const relPath = yield* validateRelPath("remove", at.relPath, false);
        const { ref, files } = yield* lookupHome("remove", at);
        if (!ref.writable) {
          return yield* new ContentError({ op: "remove", code: "denied" });
        }
        const prior = files.get(relPath);
        const actualSha256: Sha256 | null = prior ? sha256Hex(prior) : null;
        if (expect !== "any" && expect.priorSha256 !== actualSha256) {
          return yield* new ContentError({
            op: "remove",
            code: "conflict",
            actualSha256,
          });
        }
        files.delete(relPath);
        yield* PubSub.publish(changesPubSub, { tier: ref.tier, homeId: ref.homeId, relPath });
      });

      return ContentStore.of({
        homes,
        locate,
        read,
        list,
        write,
        remove,
        changes: Stream.fromPubSub(changesPubSub),
      });
    }),
  );

  /* ── 5. FakeRevitTransport (concurrent cancel, dedupe, recovery, SSE) ── */
  type EventSignal = { readonly kind: "data"; readonly text: string } | { readonly kind: "end" };
  interface OpHold {
    readonly started: Deferred.Deferred<void>;
    readonly gate: Deferred.Deferred<{
      readonly verdict?: "ok" | "failed";
      readonly result?: unknown;
    }>;
  }
  interface NextFault {
    readonly sent: "not-sent" | "uncertain";
    readonly admitBeforeFail: boolean;
  }

  let rosterRef: Ref.Ref<RevitRoster> | undefined;
  let rosterPubSub: PubSub.PubSub<RevitRoster> | undefined;
  const sessionOps = new Map<string, Map<string, FakeOpRecord>>();
  const sessionExecCounts = new Map<string, Map<string, number>>();
  const opHolds = new Map<string, OpHold>();
  const nextFaults = new Map<string, NextFault>();
  const eventPubSubs = new Map<string, PubSub.PubSub<EventSignal>>();

  const getOrCreateEventPubSub = (sessionId: string): Effect.Effect<PubSub.PubSub<EventSignal>> =>
    Effect.gen(function* () {
      const existing = eventPubSubs.get(sessionId);
      if (existing) return existing;
      const created = yield* PubSub.sliding<EventSignal>(64);
      eventPubSubs.set(sessionId, created);
      return created;
    });

  const jsonWireResponse = (status: number, payload: unknown) => ({
    status,
    body: textEncoder.encode(JSON.stringify(payload)),
  });

  const revitLayer = Layer.effect(
    RevitTransport,
    Effect.gen(function* () {
      const rRef = yield* Ref.make<RevitRoster>({ sessions: [], complete: true });
      const rPubSub = yield* PubSub.sliding<RevitRoster>(16);
      rosterRef = rRef;
      rosterPubSub = rPubSub;

      const roster: Stream.Stream<RevitRoster> = Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(rPubSub);
          const initial = yield* Ref.get(rRef);
          return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
        }),
      );

      const exchange = Effect.fn("FakeRevitTransport.exchange")(function* (
        sessionId: string,
        request: WireRequest,
      ): Effect.fn.Return<{ readonly status: number; readonly body: Uint8Array }, TransportLost> {
        const current = yield* Ref.get(rRef);
        const sessionExists = current.sessions.some((s) => s.sessionId === sessionId);
        if (!sessionExists) {
          return yield* new TransportLost({ sessionId, sent: "not-sent" });
        }

        const fault = nextFaults.get(sessionId);
        if (fault && !fault.admitBeforeFail) {
          nextFaults.delete(sessionId);
          return yield* new TransportLost({ sessionId, sent: fault.sent });
        }

        let ops = sessionOps.get(sessionId);
        if (!ops) {
          ops = new Map();
          sessionOps.set(sessionId, ops);
        }
        let counts = sessionExecCounts.get(sessionId);
        if (!counts) {
          counts = new Map();
          sessionExecCounts.set(sessionId, counts);
        }

        // POST /op/run
        if (request.method === "POST" && request.path === "/op/run") {
          const parsed = JSON.parse(request.body ?? "{}") as {
            readonly requestId?: string;
            readonly key?: string;
            readonly body?: unknown;
          };
          const requestId = parsed.requestId ?? "";
          const key = parsed.key ?? "";

          // Idempotent dedupe by requestId: never re-executes an already admitted op.
          const existing = ops.get(requestId);
          if (existing) {
            return jsonWireResponse(200, {
              requestId: existing.requestId,
              key: existing.key,
              verdict: existing.verdict,
              ...(existing.result !== undefined ? { result: existing.result } : {}),
            });
          }

          const record: FakeOpRecord = {
            requestId,
            key,
            body: parsed.body,
            verdict: "running",
          };
          ops.set(requestId, record);
          counts.set(requestId, (counts.get(requestId) ?? 0) + 1);

          // Simulate connection drop after admission (for recovery via GET /op/:id).
          if (fault && fault.admitBeforeFail) {
            nextFaults.delete(sessionId);
            record.verdict = "ok";
            record.result = { echoedKey: key, recovered: true };
            return yield* new TransportLost({ sessionId, sent: fault.sent });
          }

          const hold = opHolds.get(requestId);
          if (hold) {
            yield* Deferred.succeed(hold.started, undefined);
            const outcome = yield* Deferred.await(hold.gate);
            opHolds.delete(requestId);
            if (record.verdict === "running") {
              record.verdict = outcome.verdict ?? "ok";
              record.result = outcome.result ?? { echoedKey: key };
            }
          } else {
            record.verdict = "ok";
            record.result = { echoedKey: key };
          }

          return jsonWireResponse(200, {
            requestId: record.requestId,
            key: record.key,
            verdict: record.verdict,
            ...(record.result !== undefined ? { result: record.result } : {}),
          });
        }

        // POST /op/:id/cancel — executes concurrently, NEVER blocked by an in-flight POST /op/run.
        const cancelMatch = /^\/op\/([^/]+)\/cancel$/.exec(request.path);
        if (request.method === "POST" && cancelMatch) {
          const requestId = decodeURIComponent(cancelMatch[1]!);
          const record = ops.get(requestId);
          if (!record) {
            return jsonWireResponse(404, {
              requestId,
              verdict: "refused",
              code: "op.unknown-request",
            });
          }
          if (record.verdict === "running") {
            record.verdict = "cancelled";
          }
          return jsonWireResponse(200, {
            requestId,
            key: record.key,
            verdict: record.verdict,
          });
        }

        // GET /op/:id — recovery read
        const getMatch = /^\/op\/([^/]+)$/.exec(request.path);
        if (request.method === "GET" && getMatch) {
          const requestId = decodeURIComponent(getMatch[1]!);
          const record = ops.get(requestId);
          if (!record) {
            return jsonWireResponse(404, {
              requestId,
              verdict: "refused",
              code: "op.unknown-request",
            });
          }
          return jsonWireResponse(200, {
            requestId: record.requestId,
            key: record.key,
            verdict: record.verdict,
            ...(record.result !== undefined ? { result: record.result } : {}),
          });
        }

        return jsonWireResponse(404, { error: "not-found", path: request.path });
      });

      const events = (sessionId: string, _path: string): Stream.Stream<string, TransportLost> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const current = yield* Ref.get(rRef);
            if (!current.sessions.some((s) => s.sessionId === sessionId)) {
              return yield* new TransportLost({ sessionId, sent: "not-sent" });
            }
            const pubsub = yield* getOrCreateEventPubSub(sessionId);
            const subscription = yield* PubSub.subscribe(pubsub);
            const decoded = Stream.fromSubscription(subscription).pipe(
              Stream.timeout("25 seconds"),
              Stream.flatMap((signal) =>
                signal.kind === "end"
                  ? Stream.fail(new TransportLost({ sessionId, sent: "uncertain" }))
                  : Stream.succeed(signal.text),
              ),
              Stream.catch((cause) =>
                cause instanceof TransportLost
                  ? Stream.fail(cause)
                  : Stream.fail(new TransportLost({ sessionId, sent: "uncertain", cause })),
              ),
            );
            // Both 25s silence timeout (Stream.timeout ends cleanly) and clean EOF are TransportLost.
            return Stream.concat(
              decoded,
              Stream.fail(new TransportLost({ sessionId, sent: "uncertain" })),
            );
          }),
        );

      return RevitTransport.of({ roster, exchange, events });
    }),
  );

  /* ── 6. FakePrincipalVerifier ── */
  let verifierFn: (
    request: Request,
    via: "local" | "tailnet" | "lan" | "remote",
  ) => Verified = () => ({
    kind: "absent",
  });
  let runsPubSub: PubSub.PubSub<RunLifecycle> | undefined;

  const principalLayer = Layer.effect(
    PrincipalVerifier,
    Effect.gen(function* () {
      const pubsub = yield* PubSub.sliding<RunLifecycle>(256);
      runsPubSub = pubsub;
      return PrincipalVerifier.of({
        verify: (request, via) =>
          Effect.sync(() => {
            try {
              return verifierFn(request, via);
            } catch {
              return { kind: "rejected" as const };
            }
          }),
        runs: Stream.fromPubSub(pubsub),
      });
    }),
  );

  /* ── 7. FakeCredentials ── */
  const credentialSlots = new Map<
    string,
    { readonly header: string; readonly value: string; readonly expired?: boolean }
  >();

  const credentialsLayer = Layer.sync(Credentials, () =>
    Credentials.of({
      authorize: (slot, request) =>
        Effect.suspend(() => {
          const entry = credentialSlots.get(slot);
          if (!entry) return Effect.fail(new CredentialError({ slot, code: "absent" }));
          if (entry.expired) return Effect.fail(new CredentialError({ slot, code: "expired" }));
          const headers = new Headers(request.headers);
          headers.set(entry.header, entry.value);
          return Effect.succeed(new Request(request, { headers }));
        }),
      status: (slot) =>
        Effect.sync(() => {
          const entry = credentialSlots.get(slot);
          if (!entry) return "absent" as const;
          return entry.expired ? ("expired" as const) : ("present" as const);
        }),
    }),
  );

  /* ── 8. HostConfig + HostContributions.none + optional desktop layers ── */
  const configLayer = Layer.succeed(HostConfig, {
    serviceName: options.serviceName ?? `test-${instanceNonce.slice(0, 8)}`,
    lane: options.lane ?? "dev",
    buildStamp: options.buildStamp ?? null,
    revit: options.revit ?? true,
  });
  const contributionsLayer = Layer.succeed(HostContributions, HostContributions.none);

  const layer: Layer.Layer<InMemoryHostServices> = Layer.mergeAll(
    authorityLayer,
    cacheLayer,
    blobLayer,
    contentLayer,
    revitLayer,
    principalLayer,
    credentialsLayer,
    configLayer,
    contributionsLayer,
    PagePreviewCapturer.unavailable,
    RhvacRunner.unavailable,
  );

  const layerWithClock = Layer.mergeAll(layer, TestClock.layer());

  const controls: InMemoryHostControls = {
    authority: {
      setFence: (fence) =>
        Effect.suspend(() => {
          initialFence = fence;
          return fenceRef ? Ref.set(fenceRef, fence) : Effect.void;
        }),
    },
    blobs: {
      corrupt: (sha256, bytes) => {
        blobMap.set(sha256, new Uint8Array(bytes));
      },
    },
    content: {
      registerPointer: (pointer, opts) => {
        const ref = mintHome("project", pointer, opts?.label ?? "Project", opts?.writable ?? true);
        pointerToHome.set(pointer, ref);
        return ref;
      },
      emitChange: (address) =>
        Effect.suspend(() =>
          contentChangesPubSub
            ? PubSub.publish(contentChangesPubSub, address).pipe(Effect.asVoid)
            : Effect.void,
        ),
    },
    revit: {
      setRoster: (roster) =>
        Effect.gen(function* () {
          if (rosterRef) yield* Ref.set(rosterRef, roster);
          if (rosterPubSub) yield* PubSub.publish(rosterPubSub, roster);
        }),
      addSession: (session) =>
        Effect.gen(function* () {
          const current = rosterRef ? yield* Ref.get(rosterRef) : { sessions: [], complete: true };
          const next: RevitRoster = {
            sessions: [
              ...current.sessions.filter((s) => s.sessionId !== session.sessionId),
              session,
            ],
            complete: current.complete,
          };
          if (rosterRef) yield* Ref.set(rosterRef, next);
          if (rosterPubSub) yield* PubSub.publish(rosterPubSub, next);
        }),
      holdOp: (requestId) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const gate = yield* Deferred.make<{
            readonly verdict?: "ok" | "failed";
            readonly result?: unknown;
          }>();
          opHolds.set(requestId, { started, gate });
          return {
            started,
            release: (outcome = {}) => Deferred.succeed(gate, outcome).pipe(Effect.asVoid),
          };
        }),
      failNextExchange: (sessionId, sent, opts) => {
        nextFaults.set(sessionId, { sent, admitBeforeFail: opts?.admitBeforeFail === true });
      },
      executionCount: (sessionId, requestId) =>
        sessionExecCounts.get(sessionId)?.get(requestId) ?? 0,
      pushEvent: (sessionId, jsonText) =>
        Effect.gen(function* () {
          const pubsub = yield* getOrCreateEventPubSub(sessionId);
          yield* PubSub.publish(pubsub, { kind: "data", text: jsonText });
        }),
      endEvents: (sessionId) =>
        Effect.gen(function* () {
          const pubsub = yield* getOrCreateEventPubSub(sessionId);
          yield* PubSub.publish(pubsub, { kind: "end" });
        }),
    },
    principal: {
      setVerifier: (fn) => {
        verifierFn = fn;
      },
      emitRun: (event) =>
        Effect.suspend(() =>
          runsPubSub ? PubSub.publish(runsPubSub, event).pipe(Effect.asVoid) : Effect.void,
        ),
    },
    credentials: {
      setSlot: (slot, entry) => {
        if (entry === null) credentialSlots.delete(slot);
        else credentialSlots.set(slot, entry);
      },
    },
  };

  return { layer, layerWithClock, controls };
}

export function decodeWireJson<T = unknown>(body: Uint8Array): T {
  return JSON.parse(textDecoder.decode(body)) as T;
}
