import type { DocumentBasisRef } from "@pe/host-contracts/agent";
import { JournaledHomeWrite } from "../src/homes/index.ts";
import { drizzle } from "drizzle-orm/node-sqlite";
import { Deferred, Effect, Layer, Option, PubSub, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { cacheDbSchema } from "../../host-internal/src/sqlite/cache-db.schema.ts";
import {
  classifySqliteErrorCode,
  syncSqliteTransaction,
} from "../../host-internal/src/sqlite/error.ts";
import { peDbSchema } from "../../host-internal/src/sqlite/pe-db.schema.ts";
import {
  AuthorityDb,
  BlobError,
  BlobStore,
  CacheBlobStore,
  CacheDb,
  ContentError,
  ContentStore,
  DbError,
  HostConfig,
  HostContributions,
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

export { cacheDbSchema, peDbSchema };

/* ── Real pe.db / cache.db migrations (loaded dynamically so Gate 4 stays zero-Node) ─────── */

interface RawSqliteHandle {
  exec(sql: string): void;
  close(): void;
}

/** The one production runner (`applyEmbeddedMigrations`), bound to each db's real migration list. */
interface LoadedMigrations {
  readonly migratePe: (raw: RawSqliteHandle) => void;
  readonly migrateCache: (raw: RawSqliteHandle) => void;
}

type Migrations = readonly { readonly id: string }[];
type ApplyEmbeddedMigrations = (
  raw: RawSqliteHandle,
  migrations: Migrations,
  options?: { readonly expectedTriggers?: readonly string[] },
) => unknown;

let loadedMigrationsPromise: Promise<LoadedMigrations> | undefined;

function loadMigrations(): Promise<LoadedMigrations> {
  if (!loadedMigrationsPromise) {
    // Dynamic URL import loads the real production runner and migration modules at runtime
    // without pulling `node:sqlite` types into `tsconfig.do-compat.json` (Gate 4, `types: []`).
    const url = (name: string) =>
      new URL(`../../host-internal/src/sqlite/${name}.ts`, import.meta.url).href;
    loadedMigrationsPromise = Promise.all([
      import(url("migrate")),
      import(url("pe-db.migrations")),
      import(url("cache-db.migrations")),
    ]).then(([migrateMod, peMod, cacheMod]) => {
      const apply = (migrateMod as { applyEmbeddedMigrations: ApplyEmbeddedMigrations })
        .applyEmbeddedMigrations;
      const pe = peMod as { PE_DB_MIGRATIONS: Migrations; PE_DB_TRIGGERS: readonly string[] };
      const cache = cacheMod as { CACHE_DB_MIGRATIONS: Migrations };
      return {
        migratePe: (raw) =>
          void apply(raw, pe.PE_DB_MIGRATIONS, { expectedTriggers: pe.PE_DB_TRIGGERS }),
        migrateCache: (raw) => void apply(raw, cache.CACHE_DB_MIGRATIONS),
      };
    });
  }
  return loadedMigrationsPromise;
}

/* ── Canonical SQLite execution wrapper (shared classifier with desktop adapter) ─────────── */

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
      const code = classifySqliteErrorCode(error);
      return code
        ? Effect.fail(new DbError({ db: dbKind, label, code, cause: error }))
        : Effect.die(error);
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

/** One document row of an SDK inventory frame, as far as the fake reads it. */
interface InventoryRow {
  readonly key: DocumentBasisRef["key"];
  readonly source: DocumentBasisRef["source"];
  readonly fence: DocumentBasisRef["fence"];
  readonly changeRevision: number;
}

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
  /**
   * The links loaded in `hostKey` as Revit reads them (`revit.detail.space-status`): each placement
   * at its own basis and transform, the host at identity. `null` is a Revit that cannot read them.
   * Unset, the host loads none. The roster never carries these: the SDK inventory stream has
   * top-level documents only.
   */
  readonly setLinks: (
    sessionId: string,
    hostKey: string,
    links: ReadonlyArray<FakeLink> | null,
  ) => void;
}

/** One loaded link placement as the fake Revit reports it. */
interface FakeLink {
  readonly linkUniqueId: string;
  readonly basis: DocumentBasisRef;
  readonly toHost: ReadonlyArray<number>;
}

export interface InMemoryHostControls {
  readonly authority: {
    readonly setFence: (fence: AuthorityFence) => Effect.Effect<void>;
  };
  readonly blobs: {
    /** Overwrite stored bytes under `sha256` with mismatched bytes to test corruption detection. */
    readonly corrupt: (sha256: Sha256, bytes: Uint8Array) => void;
  };
  /** The same, in the disposable `CacheBlobStore` pool. */
  readonly cacheBlobs: {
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
}

/**
 * What survives a host restart: the authority SQLite database and the durable blob bytes. Pass the
 * same storage to a second build to reopen them on fresh service layers (a new incarnation, an
 * empty disposable cache, an empty staged-keep queue); without it every build starts empty.
 */
export interface DurableStorage {
  authority: ReturnType<typeof drizzle> | null;
  readonly blobs: Map<Sha256, Uint8Array>;
}
export const makeDurableStorage = (): DurableStorage => ({ authority: null, blobs: new Map() });

export interface InMemoryTestLayerOptions {
  readonly serviceName?: string;
  readonly durable?: DurableStorage;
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
  | CacheBlobStore
  | BlobStore
  | ContentStore
  | RevitTransport
  | PrincipalVerifier
  | HostConfig
  | HostContributions
  | RhvacRunner;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const jsonWireResponse = (status: number, payload: unknown) => ({
  status,
  body: textEncoder.encode(JSON.stringify(payload)),
});

/**
 * Create an isolated in-memory host Layer + test controls.
 * All mutable state (SQLite DBs, blobs, content homes, fences, Revit sessions, verifier) is allocated fresh inside each `Layer.effect`/`Layer.sync` build so building one
 * `Layer` twice yields two completely isolated host instances.
 */
export function createInMemoryTestLayer(options: InMemoryTestLayerOptions = {}): {
  readonly layer: Layer.Layer<InMemoryHostServices>;
  readonly layerWithClock: Layer.Layer<InMemoryHostServices | TestClock.TestClock>;
  readonly controls: InMemoryHostControls;
} {
  /* ── 1. AuthorityDb (real :memory: Drizzle SQLite + real PE_DB_MIGRATIONS & triggers) ── */
  let initialFence: AuthorityFence = { open: true, discardedAt: null };
  let latestFenceRef: Ref.Ref<AuthorityFence> | undefined;

  const authorityLayer = Layer.effect(
    AuthorityDb,
    Effect.gen(function* () {
      const incarnation = crypto.randomUUID();
      const ref = yield* Ref.make<AuthorityFence>(initialFence);
      latestFenceRef = ref;
      const migrations = yield* Effect.promise(() => loadMigrations());
      let closed = false;
      const durable = options.durable;
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => {
          if (durable?.authority) return durable.authority;
          const instance = drizzle(":memory:");
          const raw = instance.$client as unknown as RawSqliteHandle;
          raw.exec("PRAGMA foreign_keys = ON;");
          migrations.migratePe(raw);
          if (durable) durable.authority = instance;
          return instance;
        }),
        (instance) =>
          Effect.sync(() => {
            // This build stops using it either way; durable storage outlives the host.
            if (!closed) {
              closed = true;
              if (!durable) (instance.$client as unknown as RawSqliteHandle).close();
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
          () => syncSqliteTransaction(db, `authority.db:${label}`, f),
        );

      return AuthorityDb.of({
        incarnation,
        fence: Ref.get(ref),
        read,
        tx,
      });
    }),
  );

  /* ── 2. CacheDb (real :memory: Drizzle SQLite + real CACHE_DB_MIGRATIONS) ── */
  const cacheLayer = Layer.effect(
    CacheDb,
    Effect.gen(function* () {
      const migrations = yield* Effect.promise(() => loadMigrations());
      let closed = false;
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const instance = drizzle(":memory:");
          const raw = instance.$client as unknown as RawSqliteHandle;
          raw.exec("PRAGMA foreign_keys = ON;");
          migrations.migrateCache(raw);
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
          () => syncSqliteTransaction(db, `cache.db:${label}`, f),
        );

      return CacheDb.of({ read, tx });
    }),
  );

  /* ── 3. MemBlobStore (per-build Map) ── */
  let latestBlobMap: Map<Sha256, Uint8Array> | undefined;

  const blobLayer = Layer.sync(BlobStore, () => {
    const blobMap = options.durable?.blobs ?? new Map<Sha256, Uint8Array>();
    latestBlobMap = blobMap;
    return BlobStore.of({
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
    });
  });

  /* ── 3b. MemCacheBlobStore: the disposable pool, a separate per-build Map ── */
  let latestCachePool: Map<Sha256, Uint8Array> | undefined;
  const cacheBlobLayer = Layer.sync(CacheBlobStore, () => {
    const pool = new Map<Sha256, Uint8Array>();
    latestCachePool = pool;
    return CacheBlobStore.of({
      // Stored under the caller's digest, as the desktop pool does; `get` below verifies it.
      put: (sha256, bytes) =>
        Effect.sync((): BlobRef => {
          const snapshot = new Uint8Array(bytes);
          if (pool.get(sha256) === undefined || sha256Hex(pool.get(sha256)!) !== sha256)
            pool.set(sha256, snapshot);
          return { sha256, sizeBytes: snapshot.byteLength };
        }),
      get: (sha256) =>
        Effect.suspend(() => {
          const stored = pool.get(sha256);
          if (!stored) return Effect.succeed(Option.none<Uint8Array>());
          if (sha256Hex(stored) !== sha256)
            return Effect.fail(new BlobError({ op: "get", sha256, code: "corrupt" }));
          return Effect.succeed(Option.some(new Uint8Array(stored)));
        }),
      stat: (sha256) =>
        Effect.sync(() => {
          const stored = pool.get(sha256);
          return stored
            ? Option.some<BlobRef>({ sha256, sizeBytes: stored.byteLength })
            : Option.none<BlobRef>();
        }),
      remove: (sha256) => Effect.sync(() => void pool.delete(sha256)),
    });
  });

  /* ── 4. MemContentStore (per-build homes, files, pointers, PubSub) ── */
  const configuredHomes = options.initialHomes ?? [
    { tier: "user" as const, label: "User", writable: true },
    { tier: "firm" as const, label: "Firm", writable: true },
  ];
  const initialPointers = new Map<string, { readonly label: string; readonly writable: boolean }>();
  interface ContentInstance {
    readonly registerPointer: (
      pointer: string,
      opts?: { readonly label?: string; readonly writable?: boolean },
    ) => HomeRef;
    readonly changesPubSub: PubSub.PubSub<ContentAddress>;
  }
  let latestContent: ContentInstance | undefined;

  const contentLayer = Layer.effect(
    ContentStore,
    Effect.gen(function* () {
      const buildNonce = crypto.randomUUID();
      const homeRefs = new Map<string, HomeRef>();
      const homeFiles = new Map<string, Map<string, Uint8Array>>();
      const pointerToHome = new Map<string, HomeRef>();
      const changesPubSub = yield* PubSub.sliding<ContentAddress>(256);

      const mintHome = (tier: HomeTier, seed: string, label: string, writable = true): HomeRef => {
        const homeId = `home_${sha256Hex(`${buildNonce}\0${tier}\0${seed}`).slice(0, 16)}`;
        const ref: HomeRef = { tier, homeId, label, writable };
        homeRefs.set(homeId, ref);
        if (!homeFiles.has(homeId)) homeFiles.set(homeId, new Map());
        return ref;
      };

      const registerPointer = (
        pointer: string,
        opts?: { readonly label?: string; readonly writable?: boolean },
      ): HomeRef => {
        const ref = mintHome("project", pointer, opts?.label ?? "Project", opts?.writable ?? true);
        pointerToHome.set(pointer, ref);
        return ref;
      };

      for (const h of configuredHomes) {
        mintHome(h.tier, h.label, h.label, h.writable ?? true);
      }
      for (const [pointer, opts] of initialPointers) {
        registerPointer(pointer, opts);
      }

      latestContent = { registerPointer, changesPubSub };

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
        if (!(yield* JournaledHomeWrite)) yield* PubSub.publish(changesPubSub, at);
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
        if (!(yield* JournaledHomeWrite)) yield* PubSub.publish(changesPubSub, at);
      });

      return ContentStore.of({
        homes,
        locate,
        projectPublicId: (id) =>
          homeRefs.get(id)?.tier === "project" ? sha256Hex(`project\0${id}`) : null,
        read,
        folders: (under) =>
          Effect.gen(function* () {
            const base = (yield* validateRelPath("list", under.relPath, false)) + "/";
            const { files } = yield* lookupHome("list", under);
            const names = new Set<string>();
            for (const path of files.keys()) {
              const rest = path.slice(base.length);
              if (path.startsWith(base) && rest.includes("/")) names.add(rest.split("/")[0]!);
            }
            return [...names].map((name) => {
              const member = (path: string) =>
                validateRelPath("read", path, false).pipe(
                  Effect.map((rel) => files.get(base + name + "/" + rel)),
                );
              return {
                name,
                read: (path: string) =>
                  member(path).pipe(Effect.map((bytes) => bytes?.slice() ?? null)),
                has: (path: string) =>
                  member(path).pipe(Effect.map((bytes) => bytes !== undefined)),
              };
            });
          }),
        list,
        write,
        remove,
        changes: Stream.fromPubSub(changesPubSub),
      });
    }),
  );

  /* ── 5. FakeRevitTransport (per-build roster, ops, holds, faults, SSE) ── */
  let latestRevit: FakeRevitControls | undefined;

  const revitLayer = Layer.effect(
    RevitTransport,
    Effect.gen(function* () {
      const rRef = yield* Ref.make<RevitRoster>({ sessions: [], complete: true });
      const rPubSub = yield* PubSub.sliding<RevitRoster>(16);
      const sessionOps = new Map<string, Map<string, FakeOpRecord>>();
      const sessionExecCounts = new Map<string, Map<string, number>>();
      const opHolds = new Map<string, OpHold>();
      const nextFaults = new Map<string, NextFault>();
      const eventPubSubs = new Map<string, PubSub.PubSub<EventSignal>>();
      /** Each session's open documents, as its last pushed inventory frame names them. */
      const sessionDocs = new Map<string, ReadonlyArray<InventoryRow>>();
      const loadedLinks = new Map<string, ReadonlyArray<FakeLink> | null>();

      const getOrCreateEventPubSub = (
        sessionId: string,
      ): Effect.Effect<PubSub.PubSub<EventSignal>> =>
        Effect.gen(function* () {
          const existing = eventPubSubs.get(sessionId);
          if (existing) return existing;
          const created = yield* PubSub.sliding<EventSignal>(64);
          eventPubSubs.set(sessionId, created);
          return created;
        });

      latestRevit = {
        setRoster: (roster) =>
          Effect.gen(function* () {
            yield* Ref.set(rRef, roster);
            yield* PubSub.publish(rPubSub, roster);
          }),
        addSession: (session) =>
          Effect.gen(function* () {
            const current = yield* Ref.get(rRef);
            const next: RevitRoster = {
              sessions: [
                ...current.sessions.filter((s) => s.sessionId !== session.sessionId),
                session,
              ],
              complete: current.complete,
            };
            yield* Ref.set(rRef, next);
            yield* PubSub.publish(rPubSub, next);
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
            const frame = JSON.parse(jsonText) as {
              readonly documents?: ReadonlyArray<InventoryRow>;
            };
            if (Array.isArray(frame.documents)) sessionDocs.set(sessionId, frame.documents);
            const pubsub = yield* getOrCreateEventPubSub(sessionId);
            yield* PubSub.publish(pubsub, { kind: "data", text: jsonText });
          }),
        endEvents: (sessionId) =>
          Effect.gen(function* () {
            const pubsub = yield* getOrCreateEventPubSub(sessionId);
            yield* PubSub.publish(pubsub, { kind: "end" });
          }),
        setLinks: (sessionId, hostKey, links) => {
          loadedLinks.set(`${sessionId}\0${hostKey}`, links);
        },
      };

      /** `SpaceView.Status` for the target document: its host source, then each loaded link. */
      const spaceStatus = (sessionId: string, target: { readonly key?: string } | undefined) => {
        const hostKey = target?.key ?? "";
        const row = sessionDocs.get(sessionId)?.find((d) => d.key === hostKey);
        const links = loadedLinks.get(`${sessionId}\0${hostKey}`) ?? [];
        if (!row || links === null) return null;
        const source = (
          basis: DocumentBasisRef,
          linkUniqueId: string | null,
          toHost: ReadonlyArray<number>,
        ) => ({
          placement: { hostDocumentKey: hostKey, linkUniqueId },
          documentKey: basis.key,
          revision: {
            kind: "observed",
            changeRevision: basis.revision,
            opening: basis.fence,
            basis,
          },
          toHost,
          availability: "loaded",
          openWorksets: "",
        });
        const host: DocumentBasisRef = {
          key: row.key,
          source: row.source,
          fence: row.fence,
          revision: row.changeRevision,
        };
        return {
          evidence: {
            documentKey: hostKey,
            revision: row.changeRevision,
            sources: [
              source(host, null, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
              ...links.map((l) => source(l.basis, l.linkUniqueId, l.toHost)),
            ],
          },
        };
      };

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
        if (!current.sessions.some((s) => s.sessionId === sessionId)) {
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

        if (request.method === "POST" && request.path === "/op/run") {
          const parsed = JSON.parse(request.body ?? "{}") as {
            readonly requestId?: string;
            readonly key?: string;
            readonly body?: unknown;
            readonly target?: { readonly key?: string };
          };
          const requestId = parsed.requestId ?? "";
          const key = parsed.key ?? "";

          // A metadata read Revit answers from its open model; never admitted as an op.
          if (key === "revit.detail.space-status") {
            const result = spaceStatus(sessionId, parsed.target);
            return result
              ? jsonWireResponse(200, { requestId, key, verdict: "ok", result })
              : jsonWireResponse(500, {
                  requestId,
                  key,
                  verdict: "failed",
                  error: { code: "space.status", message: "Revit could not read its sources." },
                });
          }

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
            return Stream.concat(
              decoded,
              Stream.fail(new TransportLost({ sessionId, sent: "uncertain" })),
            );
          }),
        );

      return RevitTransport.of({ roster, exchange, events });
    }),
  );

  /* ── 6. FakePrincipalVerifier (per-build verifier & PubSub) ── */
  type VerifierFn = (request: Request, via: "local" | "tailnet" | "lan" | "remote") => Verified;
  let initialVerifier: VerifierFn = () => ({ kind: "absent" });
  let latestPrincipal:
    | {
        readonly state: { verifier: VerifierFn };
        readonly pubsub: PubSub.PubSub<RunLifecycle>;
      }
    | undefined;

  const principalLayer = Layer.effect(
    PrincipalVerifier,
    Effect.gen(function* () {
      const state = { verifier: initialVerifier };
      const pubsub = yield* PubSub.sliding<RunLifecycle>(256);
      latestPrincipal = { state, pubsub };
      return PrincipalVerifier.of({
        verify: (request, via) =>
          Effect.sync(() => {
            try {
              return state.verifier(request, via);
            } catch {
              return { kind: "rejected" as const };
            }
          }),
        runs: Stream.fromPubSub(pubsub),
      });
    }),
  );

  /* ── 7. HostConfig + HostContributions.none + optional desktop layers ── */
  const configLayer = Layer.sync(HostConfig, () => ({
    serviceName: options.serviceName ?? `test-${crypto.randomUUID().slice(0, 8)}`,
    lane: options.lane ?? "dev",
    buildStamp: options.buildStamp ?? null,
    revit: options.revit ?? true,
  }));
  const contributionsLayer = Layer.succeed(HostContributions, HostContributions.none);

  const layer: Layer.Layer<InMemoryHostServices> = Layer.mergeAll(
    authorityLayer,
    cacheLayer,
    blobLayer,
    cacheBlobLayer,
    contentLayer,
    revitLayer,
    principalLayer,
    configLayer,
    contributionsLayer,
    RhvacRunner.unavailable,
  );

  const layerWithClock = Layer.mergeAll(layer, TestClock.layer());

  const controls: InMemoryHostControls = {
    authority: {
      setFence: (fence) =>
        Effect.suspend(() => {
          initialFence = fence;
          return latestFenceRef ? Ref.set(latestFenceRef, fence) : Effect.void;
        }),
    },
    blobs: {
      corrupt: (sha256, bytes) => {
        latestBlobMap?.set(sha256, new Uint8Array(bytes));
      },
    },
    cacheBlobs: {
      corrupt: (sha256, bytes) => {
        latestCachePool?.set(sha256, new Uint8Array(bytes));
      },
    },
    content: {
      registerPointer: (pointer, opts) => {
        const entry = { label: opts?.label ?? "Project", writable: opts?.writable ?? true };
        initialPointers.set(pointer, entry);
        if (latestContent) return latestContent.registerPointer(pointer, entry);
        return {
          tier: "project",
          homeId: `home_${sha256Hex(`pending\0project\0${pointer}`).slice(0, 16)}`,
          label: entry.label,
          writable: entry.writable,
        };
      },
      emitChange: (address) =>
        Effect.suspend(() =>
          latestContent
            ? PubSub.publish(latestContent.changesPubSub, address).pipe(Effect.asVoid)
            : Effect.void,
        ),
    },
    revit: {
      setRoster: (roster) => Effect.suspend(() => latestRevit?.setRoster(roster) ?? Effect.void),
      addSession: (session) =>
        Effect.suspend(() => latestRevit?.addSession(session) ?? Effect.void),
      holdOp: (requestId) =>
        Effect.suspend(() => {
          if (!latestRevit) {
            return Effect.die(new Error("holdOp called before RevitTransport layer was built"));
          }
          return latestRevit.holdOp(requestId);
        }),
      failNextExchange: (sessionId, sent, opts) => {
        latestRevit?.failNextExchange(sessionId, sent, opts);
      },
      executionCount: (sessionId, requestId) =>
        latestRevit?.executionCount(sessionId, requestId) ?? 0,
      pushEvent: (sessionId, jsonText) =>
        Effect.suspend(() => latestRevit?.pushEvent(sessionId, jsonText) ?? Effect.void),
      endEvents: (sessionId) =>
        Effect.suspend(() => latestRevit?.endEvents(sessionId) ?? Effect.void),
      setLinks: (sessionId, hostKey, links) => latestRevit?.setLinks(sessionId, hostKey, links),
    },
    principal: {
      setVerifier: (fn) => {
        initialVerifier = fn;
        if (latestPrincipal) latestPrincipal.state.verifier = fn;
      },
      emitRun: (event) =>
        Effect.suspend(() =>
          latestPrincipal
            ? PubSub.publish(latestPrincipal.pubsub, event).pipe(Effect.asVoid)
            : Effect.void,
        ),
    },
  };

  return { layer, layerWithClock, controls };
}

export function decodeWireJson<T = unknown>(body: Uint8Array): T {
  return JSON.parse(textDecoder.decode(body)) as T;
}
