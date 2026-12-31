import { type Brand, Context, type Effect, type Option, Schema, type Stream } from "effect";
import type { AnyRelations, EmptyRelations } from "drizzle-orm";
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core";
import type { Caller, NativeReceipt, Observed, Touched } from "@pe/host-contracts/agent";
import type { HostLane } from "@pe/host-contracts/runtime-owner";
import type {
  OpEnvelope,
  OpRequestEnvelope,
  OpsCancelResult,
  SseEventEnvelope,
  TrackedDocumentSummary,
} from "@positive-energy/sdk-client/protocol";

export type { HostLane };

export type Sha256 = string & Brand.Brand<"Sha256">;
export type Sync<A> = A extends PromiseLike<unknown> ? never : A;
const cause = Schema.optional(Schema.Defect());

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
  readonly read: <A>(f: (db: CoreDb) => Sync<A>) => Effect.Effect<A, DbError>;
  readonly tx: <A>(label: string, f: (tx: CoreDb) => Sync<A>) => Effect.Effect<A, DbError>;
}
export type AuthorityFence =
  | { readonly open: true; readonly discardedAt: string | null }
  | { readonly open: false; readonly reason: string };
export class AuthorityDb extends Context.Service<
  AuthorityDb,
  Db & {
    readonly incarnation: string;
    readonly fence: Effect.Effect<AuthorityFence, DbError>;
  }
>()("pe/AuthorityDb") {}
export class CacheDb extends Context.Service<CacheDb, Db>()("pe/CacheDb") {}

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
    readonly put: (bytes: Uint8Array, durable?: boolean) => Effect.Effect<BlobRef, BlobError>;
    readonly get: (sha256: Sha256) => Effect.Effect<Option.Option<Uint8Array>, BlobError>;
    readonly stat: (sha256: Sha256) => Effect.Effect<Option.Option<BlobRef>, BlobError>;
    readonly stream: (sha256: Sha256) => Stream.Stream<Uint8Array, BlobError>;
  }
>()("pe/BlobStore") {}

export class CacheBlobStore extends Context.Service<
  CacheBlobStore,
  {
    readonly put: (sha256: Sha256, bytes: Uint8Array) => Effect.Effect<BlobRef, BlobError>;
    readonly get: (sha256: Sha256) => Effect.Effect<Option.Option<Uint8Array>, BlobError>;
    readonly stat: (sha256: Sha256) => Effect.Effect<Option.Option<BlobRef>, BlobError>;
    readonly remove: (sha256: Sha256) => Effect.Effect<void, BlobError>;
  }
>()("pe/CacheBlobStore") {}

export type HomeTier = "user" | "project" | "firm";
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
export interface ContentFolder<E, R = never> {
  readonly name: string;
  readonly read: (path: string) => Effect.Effect<Uint8Array | null, E, R>;
  readonly has: (path: string) => Effect.Effect<boolean, E, R>;
}
export interface ContentStores {
  readonly target: ContentAddress;
  readonly folders: readonly { readonly at: ContentAddress; readonly names: readonly string[] }[];
}
export class ContentError extends Schema.TaggedError<ContentError>()("ContentError", {
  op: Schema.Literals(["homes", "locate", "read", "list", "write", "remove"]),
  code: Schema.Literals(["home-unavailable", "conflict", "invalid-path", "denied", "io"]),
  actualSha256: Schema.optional(Schema.NullOr(Schema.String)),
  cause,
}) {}
export type Expect = { readonly priorSha256: Sha256 | null } | "any";
export class ContentStore extends Context.Service<
  ContentStore,
  {
    readonly homes: Effect.Effect<ReadonlyArray<HomeRef>, ContentError>;
    readonly locate: (pointer: string) => Effect.Effect<Option.Option<HomeRef>, ContentError>;
    readonly projectPublicId: (homeId: string) => string | null;
    readonly read: (
      at: ContentAddress,
    ) => Effect.Effect<Option.Option<BlobRef & { readonly bytes: Uint8Array }>, ContentError>;
    readonly folders: (
      under: ContentAddress,
    ) => Effect.Effect<readonly ContentFolder<ContentError>[], ContentError>;
    readonly list: (
      under: ContentAddress,
    ) => Effect.Effect<ReadonlyArray<ContentEntry>, ContentError>;
    readonly stores: (under: ContentAddress) => Effect.Effect<ContentStores, ContentError>;
    readonly write: (
      at: ContentAddress,
      bytes: Uint8Array,
      expect: Expect,
    ) => Effect.Effect<BlobRef & { readonly priorSha256: Sha256 | null }, ContentError>;
    readonly remove: (at: ContentAddress, expect: Expect) => Effect.Effect<void, ContentError>;
    readonly changes: Stream.Stream<ContentAddress>;
  }
>()("pe/ContentStore") {}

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
  readonly custody?: "controlled" | "observed";
  readonly selector: {
    readonly lane: string | null;
    readonly serviceName: string | null;
    readonly sourceRoot: string | null;
    readonly installedRoot: string | null;
  };
}
export interface RevitRoster {
  readonly sessions: ReadonlyArray<RevitSessionRef>;
  readonly complete: boolean;
}
export class TransportLost extends Schema.TaggedError<TransportLost>()("TransportLost", {
  sessionId: Schema.String,
  sent: Schema.Literals(["not-sent", "uncertain"]),
  cause,
}) {}
export class RevitTransport extends Context.Service<
  RevitTransport,
  {
    readonly roster: Stream.Stream<RevitRoster>;
    readonly invokeOp: (
      sessionId: string,
      request: OpRequestEnvelope,
    ) => Effect.Effect<OpEnvelope, TransportLost>;
    readonly getOp: (
      sessionId: string,
      requestId: string,
      memberKey?: string,
    ) => Effect.Effect<OpEnvelope, TransportLost>;
    readonly cancelOp: (
      sessionId: string,
      requestId: string,
      reason?: string,
    ) => Effect.Effect<OpsCancelResult, TransportLost>;
    readonly listDocs: (
      sessionId: string,
    ) => Effect.Effect<ReadonlyArray<TrackedDocumentSummary>, TransportLost>;
    readonly events: (
      sessionId: string,
      afterCursor?: number,
    ) => Stream.Stream<SseEventEnvelope, TransportLost>;
  }
>()("pe/RevitTransport") {}

export type PersonRole = "owner" | "client" | "guest";
export interface AgentRunRef {
  readonly thread: string;
  readonly turn: string;
}
export type Verified =
  | { readonly kind: "absent" }
  | { readonly kind: "rejected"; readonly reason?: "local-only" }
  | {
      readonly kind: "person";
      readonly role: PersonRole;
      readonly login?: string;
      readonly device?: string;
    }
  | {
      readonly kind: "mcp-client";
      readonly label: string;
      readonly readOnly: boolean;
      readonly device: string;
    }
  | {
      readonly kind: "agent";
      readonly thread: string;
      readonly turn: string | null;
      readonly stopRequested: boolean;
      readonly ancestors: ReadonlyArray<AgentRunRef>;
      readonly initiator: PersonRole;
    };
export type RunLifecycle =
  | ({ readonly type: "stop-requested" } & AgentRunRef)
  | ({ readonly type: "ended"; readonly reason: "completed" | "failed" | "stopped" } & AgentRunRef);
export class PrincipalVerifier extends Context.Service<
  PrincipalVerifier,
  {
    readonly verify: (
      request: Request,
      via: "local" | "tailnet" | "lan" | "remote",
    ) => Effect.Effect<Verified>;
    readonly runs: Stream.Stream<RunLifecycle>;
  }
>()("pe/PrincipalVerifier") {}

export class HostConfig extends Context.Service<
  HostConfig,
  {
    readonly serviceName: string;
    readonly lane: HostLane;
    readonly buildStamp: string | null;
    readonly revit: boolean;
  }
>()("pe/HostConfig") {}

export interface RequestIdentityValue {
  readonly runId?: string;
  readonly requestId: string;
  readonly caller: Caller;
  readonly readOnly: boolean;
}
export class RequestIdentity extends Context.Service<RequestIdentity, RequestIdentityValue>()(
  "pe/RequestIdentity",
) {}
export type Writer = RequestIdentityValue & Brand.Brand<"Writer">;
export interface NativeStepEvidence {
  readonly transport?: "bridge" | "sdk";
  readonly touched?: Touched;
  readonly nativeEvidence?: Observed;
  readonly opReceipt?: NativeReceipt;
  readonly bridgeReply?: "touched" | "missing-touched" | "invalid-touched";
}
export type AttemptOutcome =
  | ({ readonly kind: "succeeded"; readonly result: unknown } & NativeStepEvidence)
  | ({
      readonly kind: "failed";
      readonly status: number;
      readonly message: string;
      readonly payload?: unknown;
    } & NativeStepEvidence)
  | { readonly kind: "refused"; readonly message: string }
  | ({ readonly kind: "cancelled"; readonly notDispatched?: true } & NativeStepEvidence)
  | { readonly kind: "unknown"; readonly dispatched: boolean; readonly message: string };
export interface RouteContribution {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly mount: "Reading" | "Command";
  readonly handle: (request: Request) => Effect.Effect<Response, never, RequestIdentity>;
}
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
  static readonly none = { routes: [], steps: [] } as const;
}
