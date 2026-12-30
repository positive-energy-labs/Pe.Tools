import type { DocumentBasisRef } from "@pe/host-contracts/agent";
import {
  ERROR_CODES,
  SSE_EVENT_TYPES,
  type EffectClass,
  type EffectKnowledge,
  type JsonValue,
  type OpEnvelope,
  type OpRequestEnvelope,
  type OpVerdict,
  type OpsCancelResult,
  type PeError,
  type ResponseAvailability,
  type SseEventEnvelope,
  type TrackedDocumentSummary,
} from "@positive-energy/revit-client/protocol";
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
import { PE_TOOLS_PRODUCT_ID } from "../src/fleet/wire.ts";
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
} from "../src/index.ts";

export { cacheDbSchema, peDbSchema };

interface RawSqliteHandle {
  exec(sql: string): void;
  close(): void;
}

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

const DEFAULT_NOW_ISO = "2026-01-01T00:00:00.000Z";

export function makeOpEnvelope(input: {
  readonly requestId: string;
  readonly opName?: string;
  readonly productId?: string;
  readonly verdict: OpVerdict;
  readonly effectKnowledge?: EffectKnowledge;
  readonly responseAvailability?: ResponseAvailability;
  readonly effectClass?: EffectClass;
  readonly result?: JsonValue;
  readonly error?: PeError | null;
  readonly metadata?: JsonValue;
}): OpEnvelope {
  const effectKnowledge: EffectKnowledge =
    input.effectKnowledge ??
    (input.verdict === "committed"
      ? "confirmed"
      : input.verdict === "pending" || input.verdict === "running" || input.verdict === "abandoned"
        ? "unknown"
        : "unchanged");
  const responseAvailability: ResponseAvailability =
    input.responseAvailability ??
    (input.verdict === "committed"
      ? "available"
      : input.verdict === "pending" || input.verdict === "running"
        ? "pending"
        : "unavailable");
  return {
    productId: input.productId ?? PE_TOOLS_PRODUCT_ID,
    requestId: input.requestId,
    opName: input.opName ?? "op.test",
    requestDigest: sha256Hex(input.requestId),
    verdict: input.verdict,
    effectKnowledge,
    responseAvailability,
    effectClass: input.effectClass ?? "documentMutating",
    ...(input.result !== undefined ? { result: input.result } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
    admittedAtUtc: DEFAULT_NOW_ISO,
    ...(input.verdict !== "pending" && input.verdict !== "running"
      ? { settledAtUtc: DEFAULT_NOW_ISO }
      : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

export function makeTrackedDoc(input: {
  readonly key: string;
  readonly openIncarnationId: string;
  readonly openSequence: number;
  readonly revisionSequence: number;
  readonly keyEpoch?: number;
  readonly title?: string;
  readonly isActive?: boolean;
  readonly path?: string | null;
  readonly centralPath?: string | null;
  readonly isFamily?: boolean;
  readonly isWorkshared?: boolean;
  readonly isDetached?: boolean;
  readonly cloudModelGuid?: string | null;
}): TrackedDocumentSummary {
  const isFamily = input.isFamily ?? false;
  return {
    key: {
      id: input.key,
      kind: isFamily ? "family" : "project",
      title: input.title ?? "Model.rvt",
      modelPath: input.path ?? null,
      centralPath: input.centralPath ?? null,
      cloudModelGuid: input.cloudModelGuid ?? null,
      isDetached: input.isDetached ?? false,
      isWorkshared: input.isWorkshared ?? false,
      isCentral: false,
    },
    fence: {
      documentKeyId: input.key,
      openIncarnationId: input.openIncarnationId,
      openSequence: input.openSequence,
      revisionSequence: input.revisionSequence,
      keyEpoch: input.keyEpoch ?? 0,
    },
    isActive: input.isActive ?? true,
    openedAtUtc: DEFAULT_NOW_ISO,
  };
}

export function makeSseEvent(
  cursor: number,
  eventType: string,
  payload?: JsonValue,
  agentId = "agent-test",
): SseEventEnvelope {
  return {
    cursor,
    eventType,
    timestampUtc: DEFAULT_NOW_ISO,
    productId: PE_TOOLS_PRODUCT_ID,
    agentId,
    ...(payload !== undefined ? { payload } : {}),
  };
}

interface FakeOpRecord {
  readonly requestId: string;
  readonly opName: string;
  readonly input: JsonValue;
  verdict: "running" | "committed" | "failed" | "cancelled";
  result?: JsonValue;
  metadata?: JsonValue;
  error?: PeError;
}

type EventSignal =
  | { readonly kind: "data"; readonly event: SseEventEnvelope }
  | { readonly kind: "end" };

interface OpHold {
  readonly started: Deferred.Deferred<void>;
  readonly gate: Deferred.Deferred<{
    readonly verdict?: "committed" | "failed" | "ok";
    readonly result?: unknown;
    readonly metadata?: JsonValue;
  }>;
}

interface NextFault {
  readonly sent: "not-sent" | "uncertain";
  readonly admitBeforeFail: boolean;
}

interface FakeRevitControls {
  readonly setRoster: (roster: RevitRoster) => Effect.Effect<void>;
  readonly addSession: (session: RevitSessionRef) => Effect.Effect<void>;
  readonly holdOp: (requestId: string) => Effect.Effect<{
    readonly started: Deferred.Deferred<void>;
    readonly release: (outcome?: {
      verdict?: "committed" | "failed" | "ok";
      result?: unknown;
      metadata?: JsonValue;
    }) => Effect.Effect<void>;
  }>;
  readonly failNextExchange: (
    sessionId: string,
    sent: "not-sent" | "uncertain",
    options?: { readonly admitBeforeFail?: boolean },
  ) => void;
  readonly executionCount: (sessionId: string, requestId: string) => number;
  readonly setDocs: (
    sessionId: string,
    docs: ReadonlyArray<TrackedDocumentSummary>,
  ) => Effect.Effect<void>;
  readonly pushEvent: (sessionId: string, event: SseEventEnvelope) => Effect.Effect<void>;
  readonly endEvents: (sessionId: string) => Effect.Effect<void>;
  readonly setLinks: (
    sessionId: string,
    hostKey: string,
    links: ReadonlyArray<FakeLink> | null,
  ) => void;
  readonly setHandler: (
    sessionId: string,
    handler: (
      sessionId: string,
      request: OpRequestEnvelope,
    ) => Effect.Effect<OpEnvelope, TransportLost>,
  ) => Effect.Effect<void>;
}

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
    readonly corrupt: (sha256: Sha256, bytes: Uint8Array) => void;
  };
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

const textDecoder = new TextDecoder();

export function createInMemoryTestLayer(options: InMemoryTestLayerOptions = {}): {
  readonly layer: Layer.Layer<InMemoryHostServices>;
  readonly layerWithClock: Layer.Layer<InMemoryHostServices | TestClock.TestClock>;
  readonly controls: InMemoryHostControls;
} {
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

  let latestCachePool: Map<Sha256, Uint8Array> | undefined;
  const cacheBlobLayer = Layer.sync(CacheBlobStore, () => {
    const pool = new Map<Sha256, Uint8Array>();
    latestCachePool = pool;
    return CacheBlobStore.of({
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
        stores: (under) =>
          Effect.gen(function* () {
            const base = (yield* validateRelPath("list", under.relPath, false)) + "/";
            const { files } = yield* lookupHome("list", under);
            const names = [...files.keys()].flatMap((path) =>
              path.startsWith(base) && !path.slice(base.length).includes("/")
                ? [path.slice(base.length)]
                : [],
            );
            return { target: under, folders: [{ at: under, names }] };
          }),
        write,
        remove,
        changes: Stream.fromPubSub(changesPubSub),
      });
    }),
  );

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
      const sessionDocs = new Map<string, Map<string, TrackedDocumentSummary>>();
      const loadedLinks = new Map<string, ReadonlyArray<FakeLink> | null>();
      const sessionHandlers = new Map<
        string,
        (sessionId: string, request: OpRequestEnvelope) => Effect.Effect<OpEnvelope, TransportLost>
      >();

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

      const getOrCreateDocs = (sessionId: string): Map<string, TrackedDocumentSummary> => {
        let docs = sessionDocs.get(sessionId);
        if (!docs) {
          docs = new Map();
          sessionDocs.set(sessionId, docs);
        }
        return docs;
      };

      const applyEventToDocs = (sessionId: string, event: SseEventEnvelope) => {
        const docs = getOrCreateDocs(sessionId);
        if (
          event.eventType === SSE_EVENT_TYPES.docOpened ||
          event.eventType === SSE_EVENT_TYPES.docChanged
        ) {
          const payload = event.payload as TrackedDocumentSummary | undefined;
          if (payload?.key?.id && payload.fence) {
            docs.set(String(payload.fence.openSequence), payload);
          }
        } else if (event.eventType === SSE_EVENT_TYPES.docClosed) {
          const payload = event.payload as
            | { readonly documentKeyId?: string; readonly removedOpenIds?: readonly string[] }
            | undefined;
          const removed = new Set(payload?.removedOpenIds ?? []);
          for (const [openId, doc] of [...docs.entries()]) {
            if (removed.has(openId) || doc.key.id === payload?.documentKeyId) {
              docs.delete(openId);
            }
          }
        }
      };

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
              readonly verdict?: "committed" | "failed" | "ok";
              readonly result?: unknown;
              readonly metadata?: JsonValue;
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
        setDocs: (sessionId, docs) =>
          Effect.sync(() => {
            const map = getOrCreateDocs(sessionId);
            map.clear();
            for (const doc of docs) map.set(String(doc.fence.openSequence), doc);
          }),
        pushEvent: (sessionId, event) =>
          Effect.gen(function* () {
            applyEventToDocs(sessionId, event);
            const pubsub = yield* getOrCreateEventPubSub(sessionId);
            yield* PubSub.publish(pubsub, { kind: "data", event });
          }),
        endEvents: (sessionId) =>
          Effect.gen(function* () {
            const pubsub = yield* getOrCreateEventPubSub(sessionId);
            yield* PubSub.publish(pubsub, { kind: "end" });
          }),
        setLinks: (sessionId, hostKey, links) => {
          loadedLinks.set(`${sessionId}\0${hostKey}`, links);
        },
        setHandler: (sessionId, handler) =>
          Effect.sync(() => {
            sessionHandlers.set(sessionId, handler);
          }),
      };

      const spaceStatus = (sessionId: string, hostKey: string) => {
        const docs = sessionDocs.get(sessionId);
        const row = docs ? [...docs.values()].find((d) => d.key.id === hostKey) : undefined;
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
          key: row.key.id as DocumentBasisRef["key"],
          source: row.key.id as DocumentBasisRef["source"],
          fence: {
            incarnationId: row.fence.openIncarnationId,
            openId: String(row.fence.openSequence),
            keyEpoch: 0,
          },
          revision: row.fence.revisionSequence,
        };
        return {
          evidence: {
            documentKey: hostKey,
            revision: row.fence.revisionSequence,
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

      const recordToEnvelope = (record: FakeOpRecord): OpEnvelope =>
        makeOpEnvelope({
          requestId: record.requestId,
          opName: record.opName,
          verdict: record.verdict,
          ...(record.result !== undefined ? { result: record.result } : {}),
          ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
          ...(record.error !== undefined ? { error: record.error } : {}),
        });

      const ensureSession = (sessionId: string) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(rRef);
          if (!current.sessions.some((s) => s.sessionId === sessionId)) {
            return yield* new TransportLost({ sessionId, sent: "not-sent" });
          }
        });

      const invokeOp = Effect.fn("FakeRevitTransport.invokeOp")(function* (
        sessionId: string,
        request: OpRequestEnvelope,
      ): Effect.fn.Return<OpEnvelope, TransportLost> {
        yield* ensureSession(sessionId);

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

        const requestId = request.requestId;
        const opName = request.opName;

        if (opName === "revit.detail.space-status") {
          const metaKey =
            request.metadata &&
            typeof request.metadata === "object" &&
            !Array.isArray(request.metadata) &&
            typeof (request.metadata as { readonly key?: unknown }).key === "string"
              ? (request.metadata as { readonly key: string }).key
              : (request.expectedFence?.documentKeyId ?? "");
          const result = spaceStatus(sessionId, metaKey);
          return result
            ? makeOpEnvelope({
                requestId,
                opName,
                verdict: "committed",
                result: result as unknown as JsonValue,
              })
            : makeOpEnvelope({
                requestId,
                opName,
                verdict: "failed",
                error: {
                  code: ERROR_CODES.INTERNAL_ERROR,
                  message: "Revit could not read its sources.",
                  retryable: false,
                },
              });
        }

        const customHandler = sessionHandlers.get(sessionId);
        if (customHandler) {
          return yield* customHandler(sessionId, request);
        }

        const existing = ops.get(requestId);
        if (existing) return recordToEnvelope(existing);

        const record: FakeOpRecord = {
          requestId,
          opName,
          input: request.input ?? null,
          verdict: "running",
        };
        ops.set(requestId, record);
        counts.set(requestId, (counts.get(requestId) ?? 0) + 1);

        if (fault && fault.admitBeforeFail) {
          nextFaults.delete(sessionId);
          record.verdict = "committed";
          record.result = { echoedKey: opName, recovered: true };
          return yield* new TransportLost({ sessionId, sent: fault.sent });
        }

        const hold = opHolds.get(requestId);
        if (hold) {
          yield* Deferred.succeed(hold.started, undefined);
          const outcome = yield* Deferred.await(hold.gate);
          opHolds.delete(requestId);
          if (record.verdict === "running") {
            record.verdict = outcome.verdict === "failed" ? "failed" : "committed";
            record.result = (outcome.result ?? { echoedKey: opName }) as JsonValue;
            if (outcome.metadata !== undefined) record.metadata = outcome.metadata;
          }
        } else {
          record.verdict = "committed";
          record.result = { echoedKey: opName };
        }

        return recordToEnvelope(record);
      });

      const getOp = Effect.fn("FakeRevitTransport.getOp")(function* (
        sessionId: string,
        requestId: string,
      ): Effect.fn.Return<OpEnvelope, TransportLost> {
        yield* ensureSession(sessionId);
        const fault = nextFaults.get(sessionId);
        if (fault && !fault.admitBeforeFail) {
          nextFaults.delete(sessionId);
          return yield* new TransportLost({ sessionId, sent: fault.sent });
        }
        const record = sessionOps.get(sessionId)?.get(requestId);
        if (!record) {
          return makeOpEnvelope({
            requestId,
            opName: "op.unknown",
            verdict: "rejected",
            error: {
              code: ERROR_CODES.OP_NOT_FOUND,
              message: `Unknown request '${requestId}'.`,
              retryable: false,
            },
          });
        }
        return recordToEnvelope(record);
      });

      const cancelOp = Effect.fn("FakeRevitTransport.cancelOp")(function* (
        sessionId: string,
        requestId: string,
      ): Effect.fn.Return<OpsCancelResult, TransportLost> {
        yield* ensureSession(sessionId);
        const record = sessionOps.get(sessionId)?.get(requestId);
        if (!record) {
          return {
            requestId,
            productId: PE_TOOLS_PRODUCT_ID,
            cancelRequested: false,
            alreadySettled: false,
            currentEnvelope: makeOpEnvelope({
              requestId,
              opName: "op.unknown",
              verdict: "rejected",
              error: {
                code: ERROR_CODES.OP_NOT_FOUND,
                message: `Unknown request '${requestId}'.`,
                retryable: false,
              },
            }),
          };
        }
        const wasSettled = record.verdict !== "running";
        if (record.verdict === "running") {
          record.verdict = "cancelled";
        }
        return {
          requestId,
          productId: PE_TOOLS_PRODUCT_ID,
          cancelRequested: !wasSettled,
          alreadySettled: wasSettled,
          currentEnvelope: recordToEnvelope(record),
        };
      });

      const listDocs = Effect.fn("FakeRevitTransport.listDocs")(function* (
        sessionId: string,
      ): Effect.fn.Return<ReadonlyArray<TrackedDocumentSummary>, TransportLost> {
        yield* ensureSession(sessionId);
        const docs = sessionDocs.get(sessionId);
        return docs ? [...docs.values()] : [];
      });

      const events = (
        sessionId: string,
        _afterCursor?: number,
      ): Stream.Stream<SseEventEnvelope, TransportLost> =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* ensureSession(sessionId);
            const pubsub = yield* getOrCreateEventPubSub(sessionId);
            const subscription = yield* PubSub.subscribe(pubsub);
            const decoded = Stream.fromSubscription(subscription).pipe(
              Stream.timeout("25 seconds"),
              Stream.flatMap((signal) =>
                signal.kind === "end"
                  ? Stream.fail(new TransportLost({ sessionId, sent: "uncertain" }))
                  : Stream.succeed(signal.event),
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

      return RevitTransport.of({ roster, invokeOp, getOp, cancelOp, listDocs, events });
    }),
  );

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
      setDocs: (sessionId, docs) =>
        Effect.suspend(() => latestRevit?.setDocs(sessionId, docs) ?? Effect.void),
      pushEvent: (sessionId, event) =>
        Effect.suspend(() => latestRevit?.pushEvent(sessionId, event) ?? Effect.void),
      endEvents: (sessionId) =>
        Effect.suspend(() => latestRevit?.endEvents(sessionId) ?? Effect.void),
      setLinks: (sessionId, hostKey, links) => latestRevit?.setLinks(sessionId, hostKey, links),
      setHandler: (sessionId, handler) =>
        Effect.suspend(() => latestRevit?.setHandler(sessionId, handler) ?? Effect.void),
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
