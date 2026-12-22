/** The whole bottom of `@pe/host-core` (ADR 0072): every port a shell must provide. Imports `effect` and `drizzle-orm` types only. */
import { type Brand, Context, type Effect, type Option, Schema, type Stream } from "effect";
import type { AnyRelations, EmptyRelations } from "drizzle-orm";
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core";
import type { Caller, NativeReceipt, Observed, Touched } from "@pe/host-contracts/agent";
import type { HostLane } from "@pe/host-contracts/runtime-owner";

export type { HostLane };

/* ── 0. Shared values ─────────────────────────────────────────────────────────────────────── */
/** 64 lowercase hex. Minted only by `sha256Hex` (src/sha256.ts, pure JS, sync) or a `BlobStore`. */
export type Sha256 = string & Brand.Brand<"Sha256">;
/** A callback that cannot be async: a Promise-returning `f` is a compile error. */
export type Sync<A> = A extends PromiseLike<unknown> ? never : A;
const cause = Schema.optional(Schema.Defect());

/* ── 1. AuthorityDb / CacheDb: one shape, two tags ────────────────────────────────────────── */
/**
 * The only database surface core code sees. `TRunResult = unknown` makes `.run()` results
 * uninspectable (drivers disagree on them: use `.returning()`); `transaction`, `run`, `$client`
 * and `session` are not picked, so nested transactions and raw SQL handles cannot be reached.
 */
export type CoreDb<R extends AnyRelations = EmptyRelations> = Pick<
  SQLiteAsyncDatabase<"sync", unknown, R>,
  | "select"
  | "selectDistinct"
  | "insert"
  | "update"
  | "delete"
  | "all"
  | "get"
  | "values"
  | "$count"
  | "with"
  | "$with"
  | "query"
>;
export class DbError extends Schema.TaggedError<DbError>()("DbError", {
  db: Schema.Literals(["authority", "cache"]),
  label: Schema.String,
  code: Schema.Literals(["busy", "constraint", "corrupt", "closed", "unknown"]),
  cause,
}) {}
export interface Db {
  /** Runs `f` to completion on the calling fiber; no other fiber's SQL interleaves. */
  readonly read: <A>(f: (db: CoreDb) => Sync<A>) => Effect.Effect<A, DbError>;
  /** One IMMEDIATE transaction. `f` returning commits; `f` throwing rolls back (SQLite errors →
   *  `DbError`, anything else is a defect). A domain refusal is a returned value, never a throw. */
  readonly tx: <A>(label: string, f: (tx: CoreDb) => Sync<A>) => Effect.Effect<A, DbError>;
}
export type AuthorityFence =
  | { readonly open: true; readonly discardedAt: string | null }
  | { readonly open: false; readonly reason: string };
export class AuthorityDb extends Context.Service<
  AuthorityDb,
  Db & {
    /** Minted per open. An attempt dispatched under another incarnation is open, never redelivered. */
    readonly incarnation: string;
    /** ADR 0065 discard fence. Desktop: the sibling fence file. DO: a row. Read at every admission. */
    readonly fence: Effect.Effect<AuthorityFence, DbError>;
  }
>()("pe/AuthorityDb") {}
/** Rebuildable. Losing it loses time, never truth: no row here is referenced from `AuthorityDb`. */
export class CacheDb extends Context.Service<CacheDb, Db>()("pe/CacheDb") {}

/* ── 2. BlobStore: async SHA-256 CAS ──────────────────────────────────────────────────────── */
export interface BlobRef {
  readonly sha256: Sha256;
  readonly sizeBytes: number;
}
export class BlobError extends Schema.TaggedError<BlobError>()("BlobError", {
  op: Schema.Literals(["put", "get", "stat", "stream", "remove"]),
  sha256: Schema.NullOr(Schema.String),
  code: Schema.Literals(["corrupt", "too-large", "unavailable"]),
  cause,
}) {}
export class BlobStore extends Context.Service<
  BlobStore,
  {
    /** Idempotent; `put(b).sha256 === sha256Hex(b)`. Durable before it returns when `durable`. */
    readonly put: (bytes: Uint8Array, durable?: boolean) => Effect.Effect<BlobRef, BlobError>;
    /** Verified on read: a hash mismatch is `corrupt`, never returned bytes. Missing is `None`. */
    readonly get: (sha256: Sha256) => Effect.Effect<Option.Option<Uint8Array>, BlobError>;
    readonly stat: (sha256: Sha256) => Effect.Effect<Option.Option<BlobRef>, BlobError>;
    /** For HTTP bodies (3D `.bin`). Fails `unavailable` before the first chunk if missing. */
    readonly stream: (sha256: Sha256) => Stream.Stream<Uint8Array, BlobError>;
  }
>()("pe/BlobStore") {}

/**
 * The disposable byte pool under `CacheDb`: physically separate from `BlobStore`, so reclaiming a
 * cache byte can never unlink a retained authority byte, even one with the same SHA-256. Nothing in
 * `AuthorityDb` names a byte here. Writes are never synced; reads verify like `BlobStore`.
 */
export class CacheBlobStore extends Context.Service<
  CacheBlobStore,
  {
    /** Stored under `sha256` without re-hashing: `HeavyReadCache` names the digest it computed, or
     *  the one the Host verified at the process boundary (a staged file). `get` verifies, so a wrong
     *  name reads back as a miss, never as wrong bytes. */
    readonly put: (sha256: Sha256, bytes: Uint8Array) => Effect.Effect<BlobRef, BlobError>;
    /** Verified on read: a hash mismatch is `corrupt`, never returned bytes. Missing is `None`. */
    readonly get: (sha256: Sha256) => Effect.Effect<Option.Option<Uint8Array>, BlobError>;
    readonly stat: (sha256: Sha256) => Effect.Effect<Option.Option<BlobRef>, BlobError>;
    /** Unlink one disposable byte; absent is success. Only `HeavyReadCache` reclamation calls it. */
    readonly remove: (sha256: Sha256) => Effect.Effect<void, BlobError>;
  }
>()("pe/CacheBlobStore") {}

/* ── 3. ContentStore: person-authored files by logical address ────────────────────────────── */
export type HomeTier = "user" | "project" | "firm";
/** `relPath`: POSIX, relative, no `..`, no `\`, no drive, NFC. `homeId` is opaque and adapter-minted. */
export interface ContentAddress {
  readonly tier: HomeTier;
  readonly homeId: string;
  readonly relPath: string;
}
export interface HomeRef {
  readonly tier: HomeTier;
  readonly homeId: string;
  readonly label: string;
  readonly writable: boolean;
}
export interface ContentEntry extends BlobRef {
  readonly address: ContentAddress;
}
/** A direct child directory. Read one member or check a source file without loading its bytes. */
export interface ContentFolder<E, R = never> {
  readonly name: string;
  readonly read: (path: string) => Effect.Effect<Uint8Array | null, E, R>;
  readonly has: (path: string) => Effect.Effect<boolean, E, R>;
}
export class ContentError extends Schema.TaggedError<ContentError>()("ContentError", {
  op: Schema.Literals(["homes", "locate", "read", "list", "write", "remove"]),
  code: Schema.Literals(["home-unavailable", "conflict", "invalid-path", "denied", "io"]),
  /** Set on `conflict`: what the file holds now. */
  actualSha256: Schema.optional(Schema.NullOr(Schema.String)),
  cause,
}) {}
/** `null` = the file must not exist; `"any"` = overwrite without a precondition (imports only). */
export type Expect = { readonly priorSha256: Sha256 | null } | "any";
export class ContentStore extends Context.Service<
  ContentStore,
  {
    readonly homes: Effect.Effect<ReadonlyArray<HomeRef>, ContentError>;
    /** Resolve the target document's full relative pointer to a logical home. */
    readonly locate: (pointer: string) => Effect.Effect<Option.Option<HomeRef>, ContentError>;
    /** Work identity of a registered project storage address, from this adapter alone. */
    readonly projectPublicId: (homeId: string) => string | null;
    readonly read: (
      at: ContentAddress,
    ) => Effect.Effect<Option.Option<BlobRef & { readonly bytes: Uint8Array }>, ContentError>;
    readonly folders: (
      under: ContentAddress,
    ) => Effect.Effect<readonly ContentFolder<ContentError>[], ContentError>;
    /** Every file under the prefix, recursively; `relPath: ""` is the home root. */
    readonly list: (
      under: ContentAddress,
    ) => Effect.Effect<ReadonlyArray<ContentEntry>, ContentError>;
    /** Atomic (stage then rename, on first save too). Compare-and-swap on `expect`. */
    readonly write: (
      at: ContentAddress,
      bytes: Uint8Array,
      expect: Expect,
    ) => Effect.Effect<BlobRef & { readonly priorSha256: Sha256 | null }, ContentError>;
    readonly remove: (at: ContentAddress, expect: Expect) => Effect.Effect<void, ContentError>;
    /** A hint, never truth: at-least-once, may coalesce, may fire for no change. `relPath: ""` =
     *  "something under this home". The reader re-reads and compares `sha256`. */
    readonly changes: Stream.Stream<ContentAddress>;
  }
>()("pe/ContentStore") {}

/* ── 4. RevitTransport: discovery + a dumb wire ───────────────────────────────────────────── */
export interface RevitSessionRef {
  readonly sessionId: string;
  readonly process: {
    readonly id: number;
    readonly startUtcUnixMs: number;
    readonly instanceId: string;
  };
  readonly year: number;
  readonly sdkSessionId: string | null;
  readonly buildStamp: string | null;
  /** Observed selector metadata for explicit targeting; never identity, never persisted. */
  readonly selector: {
    readonly lane: string | null;
    readonly serviceName: string | null;
    readonly sourceRoot: string | null;
    readonly installedRoot: string | null;
  };
}
/** `complete: false` means some process could not be read: absence is then not death evidence. */
export interface RevitRoster {
  readonly sessions: ReadonlyArray<RevitSessionRef>;
  readonly complete: boolean;
}
export class TransportLost extends Schema.TaggedError<TransportLost>()("TransportLost", {
  sessionId: Schema.String,
  /** `not-sent`: provably never left. `uncertain`: may have been admitted; read `GET /op/:id`. */
  sent: Schema.Literals(["not-sent", "uncertain"]),
  cause,
}) {}
export interface WireRequest {
  readonly method: "GET" | "POST";
  /** Path and query from the generated `BridgeWireRoutes`; core builds it, the transport forwards it. */
  readonly path: string;
  readonly body?: string;
}
export class RevitTransport extends Context.Service<
  RevitTransport,
  {
    /** The current roster on subscribe, then one per change. The adapter owns polling and pid probes. */
    readonly roster: Stream.Stream<RevitRoster>;
    /** Any HTTP status is a success here; verdict decoding is core's. Never retries, never queues:
     *  two exchanges to one session run concurrently (cancel must not wait behind run). */
    readonly exchange: (
      sessionId: string,
      request: WireRequest,
    ) => Effect.Effect<{ readonly status: number; readonly body: Uint8Array }, TransportLost>;
    /** One JSON text per event. Fails `TransportLost` after 25 s of silence (keepalives are the
     *  transport's); a clean end is also a loss. Endpoint and token never leave the adapter. */
    readonly events: (sessionId: string, path: string) => Stream.Stream<string, TransportLost>;
  }
>()("pe/RevitTransport") {}

/* ── 5. PrincipalVerifier: the auth edge ────────────────────────────────────── */
export type PersonRole = "owner" | "client" | "guest";
export interface AgentRunRef {
  readonly thread: string;
  readonly turn: string;
}
export type Verified =
  | { readonly kind: "absent" }
  | { readonly kind: "rejected" }
  | {
      readonly kind: "person";
      readonly role: PersonRole;
      readonly login?: string;
      readonly device?: string;
    }
  | {
      readonly kind: "agent";
      readonly thread: string;
      /** The attributed turn for this call/hop; null between turns. */
      readonly turn: string | null;
      /** True if Stop was already asked when this was verified: admission refuses on it. */
      readonly stopRequested: boolean;
      /** Subagent ancestors, nearest first; the last is the root run. */
      readonly ancestors: ReadonlyArray<AgentRunRef>;
      /** The person whose turn this is. An agent never holds more authority than this role. */
      readonly initiator: PersonRole;
    };
export type RunLifecycle =
  | ({ readonly type: "stop-requested" } & AgentRunRef)
  | ({ readonly type: "ended"; readonly reason: "completed" | "failed" | "stopped" } & AgentRunRef);
export class PrincipalVerifier extends Context.Service<
  PrincipalVerifier,
  {
    /** Once per door crossing, never cached by core. `via` is a transport fact the shell's server
     *  measures from the socket; it is never read from a header. Never fails: outage is `rejected`. */
    readonly verify: (
      request: Request,
      via: "local" | "tailnet" | "lan" | "remote",
    ) => Effect.Effect<Verified>;
    /** Feeds core's `RunRegistry`, which cancels in-flight steps. Admission does not depend on this
     *  stream's latency: it reads `stopRequested` from `verify`. */
    readonly runs: Stream.Stream<RunLifecycle>;
  }
>()("pe/PrincipalVerifier") {}

/* ── 6. HostConfig: a value, not a port ───────────────────────────────────────────────────── */
/** No OS path, pid or executable here: those are the shell's. Clock and Tracer are Effect's own. */
export class HostConfig extends Context.Service<
  HostConfig,
  {
    readonly serviceName: string;
    readonly lane: HostLane;
    readonly buildStamp: string | null;
    readonly revit: boolean;
  }
>()("pe/HostConfig") {}

/* ── 7. HostContributions: what a shell adds ──────────────────────────────────────────────── */
/** Value carried by `RequestIdentity`: who crossed the door, under which request, and whether writes are forbidden. */
export interface RequestIdentityValue {
  readonly requestId: string;
  readonly caller: Caller;
  readonly readOnly: boolean;
}
/** Per-request identity; core provides it around every route and tool call. */
export class RequestIdentity extends Context.Service<RequestIdentity, RequestIdentityValue>()(
  "pe/RequestIdentity",
) {}
/** Branded write-capable identity. Minted only by `writer(id)` in `src/identity.ts` after checking `readOnly` and `RunRegistry`. */
export type Writer = RequestIdentityValue & Brand.Brand<"Writer">;
/** Optional native model-change evidence carried from a bridge/SDK wire reply onto the journal receipt step. */
export interface NativeStepEvidence {
  readonly transport?: "bridge" | "sdk";
  readonly touched?: Touched;
  readonly nativeEvidence?: Observed;
  readonly opReceipt?: NativeReceipt;
  readonly bridgeReply?: "touched" | "missing-touched" | "invalid-touched";
}
/** The seam-2 outcome, defined once and shared with `RevitFleet.dispatch`. */
export type AttemptOutcome =
  | ({ readonly kind: "succeeded"; readonly result: unknown } & NativeStepEvidence)
  | ({
      readonly kind: "failed";
      readonly status: number;
      readonly message: string;
      readonly payload?: unknown;
    } & NativeStepEvidence)
  | { readonly kind: "refused"; readonly message: string } // provably not dispatched
  | ({ readonly kind: "cancelled"; readonly notDispatched?: true } & NativeStepEvidence)
  | { readonly kind: "unknown"; readonly dispatched: boolean; readonly message: string };
export interface RouteContribution {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  /** Must sit under a prefix the core does not own; a clash fails the boot, never shadows. */
  readonly path: string;
  readonly mount: "Reading" | "Command";
  readonly handle: (request: Request) => Effect.Effect<Response, never, RequestIdentity>;
}
/** A journal step kind the core cannot run itself (today: the `pe-revit` CLI child). Same three
 *  verbs and the same honesty as the Fleet: no retry, `opState` is the only recovery read. */
export interface StepContribution {
  readonly kind: string;
  readonly dispatch: (step: {
    readonly requestId: string;
    readonly key: string;
    readonly input: unknown;
  }) => Effect.Effect<AttemptOutcome>;
  readonly opState: (requestId: string) => Effect.Effect<AttemptOutcome>;
  readonly cancel: (requestId: string) => Effect.Effect<void>;
}
export class HostContributions extends Context.Service<
  HostContributions,
  {
    readonly routes: ReadonlyArray<RouteContribution>;
    readonly steps: ReadonlyArray<StepContribution>;
  }
>()("pe/HostContributions") {
  /** The cloud shell, and Gate 3's default. */
  static readonly none = { routes: [], steps: [] } as const;
}
