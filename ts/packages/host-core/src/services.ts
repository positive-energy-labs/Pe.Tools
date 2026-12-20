import type { z } from "zod";
import type { Safety } from "@pe/host-contracts/agent";
import type { CatalogReadKey, ReadHandle } from "@pe/host-contracts/agent/handle";
import type { HostOwnedNativeKey } from "@pe/host-contracts/operation-types";
// @pe/host-core/src/services.ts — the inter-slice contract. Tags and types only: no Layer, no body.
// Each tag names its ONE owning slice; every other slice only consumes it. Owners add `static layer`
// in their own folder (`fleet/`, `journal/`, `cache/`, `history/`, `reads/`, `homes/`), never here.
import type {
  ActionReceipt,
  adoptedSchema,
  Address,
  Caller,
  Claim,
  Consumed,
  DocumentActTarget,
  DocumentMark,
  DocumentKey,
  DocumentLineageEvent,
  ExecutionTarget,
  FeedDep,
  Footprint,
  NativeArgs,
  NativeValue,
  HistoryPoint as WireHistoryPoint,
  RouteStatePatch,
  StatelessRead,
  WorkEdit,
  WorkKey,
  WorkPath,
} from "@pe/host-contracts/agent";
import type { ConsumedInputs, SavedSelection, WorkInputRef } from "./selection/schema.ts";
import { Context, Effect, type Option, Schema, type Stream } from "effect";

import type {
  AgentRunRef,
  AttemptOutcome,
  BlobRef,
  ContentAddress,
  ContentEntry,
  Expect,
  HomeRef,
  RequestIdentity,
  RevitSessionRef,
  RunLifecycle,
  Sha256,
  Writer,
} from "./ports.ts";

/**
 * Catalog Reads Revit declares `Internal = true`: its `OpCallGate.Require` refuses them unless the
 * call carries the derived command (or route) that owns them, so no plain read surface can reach one.
 */
type InternalReadKey = {
  [K in CatalogReadKey]: Safety[K] extends { internal: true } ? K : never;
}[CatalogReadKey];
/**
 * The derived-command provenance a native read must carry: an internal Read names its owner, so
 * `null` (or nothing) does not compile for one; every other Read may say `null`.
 */
type NativeVia<K extends CatalogReadKey> = NativeViaTable[K];
// The lookup lets a door generic over public read keys pass `null`.
type NativeViaTable = {
  [K in CatalogReadKey]: K extends InternalReadKey ? string : string | null;
};

/** The one failure that crosses a slice boundary. Port errors (`DbError`, `BlobError`,
 *  `TransportLost`, `ContentError`) are mapped by the slice that owns the port call, never leaked. */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  problem: Schema.String, // dotted code, e.g. "run.stopped", "read.refresh-needed", "home.conflict"
  message: Schema.String,
  status: Schema.Number,
}) {}

/* ── 1. w2-revit-fleet ────────────────────────────────────────────────────────────────────── */
export interface FleetDocument {
  readonly sessionId: string;
  readonly act: DocumentActTarget;
  readonly title: string;
  readonly isActive: boolean;
  readonly changeRevision: number;
  /** SDK basis source: the model the bytes descend from. */
  readonly source: DocumentKey;
  /** Absent while this host cannot attest uninterrupted delivery for the opening. */
  readonly connection?: string;
  readonly isFamilyDocument?: boolean;
  readonly address?: Address | null;
  readonly projectHome?: string | null;
  readonly path?: string | null;
  readonly centralPath?: string | null;
  readonly persistence?: "cloud" | "local-workshared" | "local" | "unsaved" | null;
  readonly window?: "windowed" | "headless" | null;
  readonly isModified?: boolean;
  /**
   * The documents that load this one (SDK `LiveDocument.Hosts`). The SDK inventory stream publishes
   * top-level documents only (`hosts: []`), never a loaded link's row, so this never says which links
   * a host has loaded; Space reads that from Revit (`space/live-state.ts`).
   */
  readonly hosts?: ReadonlyArray<DocumentKey>;
}
export interface FleetRoster {
  readonly sessions: ReadonlyArray<RevitSessionRef>;
  readonly documents: ReadonlyArray<FleetDocument>;
  /** Attested Save As / key-epoch lineage events observed across connected sessions. */
  readonly lineage?: ReadonlyArray<DocumentLineageEvent>;
  /** False while some Revit process is unreadable: absence is then not evidence of death. */
  readonly complete: boolean;
}
export type FleetEvent =
  | { readonly type: "roster"; readonly roster: FleetRoster }
  | { readonly type: "document-changed"; readonly document: FleetDocument }
  | { readonly type: "session-ended"; readonly sessionId: string };
export interface Attempt {
  readonly requestId: string;
  readonly intentSha: Sha256;
  readonly sessionId: string;
  readonly key: string;
  readonly body: unknown;
  /** The basis a write must find: its sealed review, or the basis the previous step of its command returned. */
  readonly reviewed?: DocumentMark;
  /**
   * A chained step only: the revision its predecessor started from. A roster between it and
   * `reviewed.changeRevision` is still delivering the predecessor's own edits.
   */
  readonly reviewedSince?: number;
  readonly target: DocumentActTarget | null;
  /** Derived command provenance forwarded on `/op` for `Internal == true` ops (`null` for direct `/call`; `RevitRead.native` forwards its caller's `via`). */
  readonly via: string | null;
}
/** Only a decoded wire target confirms an opening. An explicit invalid field survives as malformed. */
export type ReportedOpening =
  | { readonly ranOn: DocumentActTarget; readonly ranOnMalformed?: never }
  | { readonly ranOn: null; readonly ranOnMalformed?: true };

export type Dispatched = ReportedOpening & {
  readonly outcome: AttemptOutcome;
  /** Verified native evidence, already in `BlobStore`. */
  readonly evidence: BlobRef | null;
};
export class RevitFleet extends Context.Service<
  RevitFleet,
  {
    readonly roster: Effect.Effect<FleetRoster>;
    /** Current roster first, then every change. */
    readonly events: Stream.Stream<FleetEvent>;
    /** Waits its turn in the session's serial slot. Never retries; `unknown` is an honest answer. */
    readonly dispatch: (attempt: Attempt) => Effect.Effect<Dispatched>;
    /** The only recovery read. Asks Revit about an id; never re-sends a body. */
    readonly opState: (sessionId: string, requestId: string) => Effect.Effect<Dispatched>;
    /** Bypasses the slot and any in-flight send of the same id. Idempotent; unknown ids are a no-op. */
    readonly cancel: (requestId: string) => Effect.Effect<void>;
  }
>()("pe/RevitFleet") {}
/**
 * A native read's input plus the derived-command provenance it forwards onto `Attempt.via` (D-015).
 * Required on every call; an `Internal == true` Read (`InternalReadKey`) must name its owner.
 */
export type RevitReadArgs<K extends CatalogReadKey> = NativeArgs<K> & {
  readonly via: NativeVia<K>;
};
/** The read-only face of the Fleet: the only Revit door inside `ReadR`. Every call records its dep. */
export class RevitRead extends Context.Service<
  RevitRead,
  {
    readonly native: <K extends CatalogReadKey>(
      key: K,
      args: RevitReadArgs<K>,
    ) => Effect.Effect<NativeValue<K>, Refused, FeedDeps | RequestIdentity>;
    /**
     * A native read a host operation owns (`HostOwnedNativeKey`, scripts/host-answers.ts). Its one
     * caller is that operation's dispatch, which names itself in `via`; every public door refuses it.
     */
    readonly owned: <K extends HostOwnedNativeKey>(
      key: K,
      args: NativeArgs<K> & { readonly via: string },
    ) => Effect.Effect<NativeValue<K>, Refused, FeedDeps | RequestIdentity>;
    readonly documents: Effect.Effect<ReadonlyArray<FleetDocument>, never, FeedDeps>;
  }
>()("pe/RevitRead") {}

/* ── 2. w2-journal-and-stop ───────────────────────────────────────────────────────────────── */
/** Project-document acts held for the person (ADR 0038 / ADR 0052). */
export type HeldActionKind = "synchronize" | "discard";
export type WriteEvidence =
  | { readonly kind: "op-attempt"; readonly stepId: string }
  | { readonly kind: "home-write"; readonly seq: number; readonly sha256: Sha256 | null };
export type StepDispatched = Dispatched & { readonly stepId: string };
export interface RetirementCellSpec {
  readonly work: WorkKey;
  readonly consumedAt: number;
  readonly path: WorkPath;
  readonly valueHash: Sha256;
  readonly stepId?: string;
}
export type ConfirmationToken = RetirementCellSpec;
export type ConfirmedToken = {
  readonly token: ConfirmationToken;
  readonly evidence: WriteEvidence;
};
export interface BindContext {
  readonly by: Writer;
  readonly requestId: string;
  readonly admissionId: string;
  readonly target?: ExecutionTarget;
  readonly previewRef?: string;
  readonly incarnation: string;
  readonly readReceipts: (query: {
    readonly id?: string;
    readonly document?: DocumentKey;
  }) => Effect.Effect<ReadonlyArray<ActionReceipt>>;
}
export interface Bound<P> {
  readonly prepared: P;
  readonly claims: ReadonlyArray<Claim>;
  readonly consumes: ReadonlyArray<Consumed>;
  readonly footprint: Footprint;
  readonly target?: ExecutionTarget;
  readonly previewRef?: string;
  /** Held project-document acts (synchronize / discard — ADR 0038/0052) are refused unless explicitly released. */
  readonly held?: { readonly kind: HeldActionKind; readonly message: string } | null;
}
export interface StepRunner {
  readonly native: (step: {
    readonly key: string;
    readonly sessionId: string;
    readonly body: unknown;
    readonly target: DocumentActTarget | null;
    readonly requestId?: string;
    /** Optional override for derived command provenance; omitted stamps the owning command's `key`. */
    readonly via?: string | null;
  }) => Effect.Effect<StepDispatched, Refused>;
  readonly contributed: (step: {
    readonly kind: string;
    readonly key: string;
    readonly input: unknown;
    readonly requestId?: string;
  }) => Effect.Effect<StepDispatched, Refused>;
  /** Durably records token confirmations after verifying real AuthorityDb write evidence in `tx`. */
  readonly confirm: (entries: ReadonlyArray<ConfirmedToken>) => Effect.Effect<void, Refused>;
}
export interface StepRecovery {
  readonly opState: (sessionId: string, requestId: string) => Effect.Effect<Dispatched, Refused>;
  readonly contributedOpState: (
    kind: string,
    requestId: string,
  ) => Effect.Effect<Dispatched, Refused>;
}
export interface CommandRunResult {
  readonly result?: unknown;
  /** Runtime-unforgeable confirmation tokens paired with real write evidence for verified leaves. */
  readonly confirmedTokens?: ReadonlyArray<ConfirmedToken>;
}
export interface Command<I, P = unknown> {
  readonly key: string;
  readonly bind: (
    input: I,
    ctx: BindContext,
  ) => Effect.Effect<
    Bound<P>,
    Refused,
    RevitRead | WorkRead | HomeRead | FeedDeps | RequestIdentity
  >;
  readonly run: (prepared: P, step: StepRunner) => Effect.Effect<CommandRunResult, Refused>;
  readonly recover?: (
    prepared: P,
    recovery: StepRecovery,
  ) => Effect.Effect<CommandRunResult, Refused>;
}
export class ActionJournal extends Context.Service<
  ActionJournal,
  {
    /** Binds, checks claims & held acts, admits, runs, and conditionally retires a typed `Command`. */
    readonly execute: <I, P>(
      command: Command<I, P>,
      input: I,
      by: Writer,
      options?: {
        readonly id?: string;
        readonly target?: ExecutionTarget;
        readonly previewRef?: string;
        readonly intentSha?: Sha256;
        readonly wait?: boolean;
        readonly resent?: boolean;
        readonly sentAt?: string;
      },
    ) => Effect.Effect<ActionReceipt, Refused, RevitRead | WorkRead | HomeRead | FeedDeps>;
    /** Authoritative pre-target recovery by original action ID (regardless of visibility). */
    readonly recover: (
      id: string,
      intentSha: Sha256,
      caller: Caller,
      options?: {
        readonly resent?: boolean;
        readonly sentAt?: string;
        /** Legacy raw-/actions matcher; invoked only when author matches and stored hash is raw admission hash. */
        readonly matchesLegacy?: (stored: ActionReceipt) => boolean;
      },
    ) => Effect.Effect<ActionReceipt | null, Refused>;
    /** Resolves at the terminal row. Survives the caller's interruption: the journal owns the work. */
    readonly wait: (id: string) => Effect.Effect<ActionReceipt, Refused>;
    /** Only rows the caller may see. */
    readonly read: (query: {
      readonly id?: string;
      readonly document?: DocumentKey;
    }) => Effect.Effect<ReadonlyArray<ActionReceipt>, never, RequestIdentity>;
    readonly cancel: (
      id: string,
      by: Writer,
    ) => Effect.Effect<{ readonly receipt: ActionReceipt; readonly signalled: boolean }, Refused>;
    /** Stop: blocks every queued step and cancels every dispatched step of the run and its
     *  descendants (`RevitFleet.cancel` per step). Returns how many actions it touched. */
    readonly cancelRun: (run: AgentRunRef) => Effect.Effect<number>;
    /** Boot and reconnect: settles interrupted attempts from `RevitFleet.opState`, one read each. */
    readonly reconcile: (sessionId?: string) => Effect.Effect<void>;
  }
>()("pe/ActionJournal") {}
export class RunRegistry extends Context.Service<
  RunRegistry,
  {
    /** Called by the doors after `PrincipalVerifier.verify`; `stopRequested` opens it already stopped. */
    readonly open: (
      run: AgentRunRef,
      ancestors: ReadonlyArray<AgentRunRef>,
      stopRequested: boolean,
    ) => Effect.Effect<void>;
    /** Fed from `PrincipalVerifier.runs`. `stop-requested` calls `ActionJournal.cancelRun` before it returns. */
    readonly apply: (event: RunLifecycle) => Effect.Effect<void>;
    /** Every write door calls this (journal admission, Work, Homes). A non-agent caller passes; an
     *  agent needs an open, unstopped run with no stopped ancestor. Synchronous inside: no await
     *  separates this check from the write it guards. */
    readonly assertRunAdmission: (caller: Caller) => Effect.Effect<void, Refused>;
  }
>()("pe/RunRegistry") {}

/* ── 3. w2-cache-and-history ──────────────────────────────────────────────────────────────── */
/** `digest` covers every input that changes the answer (args, change revision, contract version). */
export interface CacheKey {
  readonly kind: string;
  readonly scope: string;
  readonly digest: Sha256;
}
/** `decode` throwing is a miss, never a failure: the cache is disposable. */
export interface CacheCodec<A> {
  readonly encode: (value: A) => Uint8Array;
  readonly decode: (bytes: Uint8Array) => A;
}
export interface Cached<A> {
  readonly value: A;
  readonly blob: BlobRef;
  readonly reused: boolean;
}
export interface Observation {
  readonly id: string;
  readonly capturedAt: string;
}
export class HeavyReadCache extends Context.Service<
  HeavyReadCache,
  {
    readonly get: <A>(
      key: CacheKey,
      codec: CacheCodec<A>,
    ) => Effect.Effect<Option.Option<Cached<A>>>;
    readonly put: <A>(
      key: CacheKey,
      codec: CacheCodec<A>,
      value: A,
      observation?: Observation,
    ) => Effect.Effect<Cached<A>, Refused>;
    /** Raw bytes the Host already verified against `sha256` (a staged file), stored as they are:
     *  no codec copy and no second hash. Reads verify, so a wrong digest is a miss. */
    readonly putVerified: (
      key: CacheKey,
      sha256: Sha256,
      bytes: Uint8Array,
    ) => Effect.Effect<void, Refused>;
    /** The digests a bounded kind's entries are stored under, newest first: unverified, as reads verify. */
    readonly held: (kind: string) => Effect.Effect<ReadonlyArray<Sha256>>;
    readonly byId: <A>(
      kind: string,
      id: string,
      codec: CacheCodec<A>,
    ) => Effect.Effect<Option.Option<Cached<A>>>;
    readonly history: (
      kind: string,
      scope: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<Observation>>;
    /** The newest entry of a kind and scope whatever its digest: "show the last capture, marked stale". */
    readonly latest: <A>(
      kind: string,
      scope: string,
      codec: CacheCodec<A>,
    ) => Effect.Effect<Option.Option<Cached<A> & { readonly digest: Sha256 }>>;
    readonly invalidateScope: (scope: string, kind?: string) => Effect.Effect<number>;
    /** Enforce the byte and age limits now: drops the oldest entries and unlinks their disposable
     *  bytes (`CacheBlobStore`), never an authority byte. `put` runs it after every write. */
    readonly reclaim: Effect.Effect<CacheReclaimed>;
  }
>()("pe/HeavyReadCache") {}
export interface CacheReclaimed {
  readonly rows: number;
  readonly blobs: number;
  readonly bytes: number;
}
export interface HistoryPoint {
  readonly id: string;
  readonly document: DocumentKey;
  readonly seq: number;
  readonly atMs: number;
  /**
   * The Space model state (`basisId`) the document's live opening was attested at when sealed, or
   * null when it was sealed with none (closed, or no capture of that opening): its Space questions
   * then answer only from an exactly named observation.
   */
  readonly basisId: string | null;
  readonly openingGap?: WireHistoryPoint["openingGap"];
  readonly reason:
    | { readonly kind: "captured" }
    | { readonly kind: "write"; readonly receipt: string }
    | { readonly kind: "restore"; readonly from: string };
}
/** One answer a surface took, exactly as `ReadDoor` gave it, with the inputs it consumed. */
export interface Publication {
  readonly read: string;
  readonly argsKey: string;
  readonly answer: StatelessRead;
  /** Frozen at evaluation, apart from the Work a point captures later. */
  readonly inputs: ConsumedInputs;
}
/** One Work a point captured, by exact revision and content. */
export interface CapturedWork extends WorkInputRef {
  readonly doc: unknown;
}
/** One retained input a point names but cannot serve: scoped to that input, never the point. */
export interface PointGap {
  readonly role: "publication" | "work" | "consumed-work";
  readonly reason: "missing" | "corrupt";
  /** The read or Work address the gap belongs to. */
  readonly subject: string;
}
/** Everything one point retained; each unreadable input is a scoped gap. */
export interface PointView {
  readonly point: HistoryPoint;
  readonly publications: ReadonlyArray<Publication>;
  readonly work: ReadonlyArray<CapturedWork>;
  /**
   * Space membership, as one watermark: the point holds exactly the document's observed captures
   * whose `commitSeq` is at or below it (committed before the seal). Rehearsals never count.
   */
  readonly observedThrough: number;
  /** Pin membership, as one watermark: the pins committed before the seal (`space/pin-seq.ts`). */
  readonly pinnedThrough: number;
  readonly gaps: ReadonlyArray<PointGap>;
}
export class CheckpointHistory extends Context.Service<
  CheckpointHistory,
  {
    /**
     * Off the read path: returns once queued, never delays or fails the live answer. `retained` is
     * the consumed Work bytes. Taken in order with seals, it lands as a durable pending row (bytes
     * before the row) that the document's next point seals; a restart keeps it.
     */
    readonly keep: (
      document: DocumentKey,
      publication: Publication,
      retained: ReadonlyArray<Uint8Array>,
    ) => Effect.Effect<void>;
    /**
     * The question was asked again and gave no answer to keep (a gap): queued like `keep`, it ends
     * the older answer's standing at the next point, durably, so nothing revives it.
     */
    readonly withdraw: (
      document: DocumentKey,
      read: string,
      argsKey: string,
    ) => Effect.Effect<void>;
    /** Resolves once every `keep` and `withdraw` queued before it is durable (or let go). */
    readonly settled: Effect.Effect<void>;
    /** Seals what was kept, plus the document's Work and observed evidence, into a point. */
    readonly record: (
      document: DocumentKey,
      reason: HistoryPoint["reason"],
    ) => Effect.Effect<HistoryPoint, Refused>;
    readonly list: (document: DocumentKey) => Effect.Effect<ReadonlyArray<HistoryPoint>>;
    /** Why the document's last seal was refused, durably, until a seal of it succeeds again. */
    readonly stopped: (document: DocumentKey) => Effect.Effect<Option.Option<string>>;
    /** Stored answers only: nothing is re-read from Revit or a home. */
    readonly at: (pointId: string) => Effect.Effect<Option.Option<PointView>>;
    /** One consumed Work document by its content digest, verified. */
    readonly consumedWork: (ref: WorkInputRef) => Effect.Effect<Option.Option<unknown>>;
  }
>()("pe/CheckpointHistory") {}

/* ── 4. w2-read-door-and-products ─────────────────────────────────────────────────────────── */
/** Provided by `ReadDoor` around each evaluation. Leaf services call it; product code never does. */
/** One Work input an evaluation consumed, with its exact bytes for the seal to persist. */
export interface ConsumedInput {
  readonly ref: WorkInputRef;
  readonly bytes: Uint8Array;
}
export class FeedDeps extends Context.Service<
  FeedDeps,
  {
    readonly record: (dep: FeedDep) => Effect.Effect<void>;
    /** The stamper: a leaf names the exact input it returned (revision and content). */
    readonly consume: (input: ConsumedInput) => Effect.Effect<void>;
  }
>()("pe/FeedDeps") {}
export class WorkRead extends Context.Service<
  WorkRead,
  {
    readonly get: (
      key: WorkKey,
    ) => Effect.Effect<{ readonly doc: unknown; readonly revision: number }, Refused, FeedDeps>;
    /** The Work's retained edits, oldest first (the Timeline's acks derive from these). */
    readonly history: (key: WorkKey) => Effect.Effect<ReadonlyArray<WorkEdit>, Refused, FeedDeps>;
    /** Every stored Work, unvalidated: the census. `current` is false for another schema stamp. */
    readonly list: Effect.Effect<WorkCensus, Refused>;
    /** Save As lineage events whose move landed but whose shell install has not settled. */
    readonly landedMoves: Effect.Effect<ReadonlyArray<string>, Refused>;
  }
>()("pe/WorkRead") {}
export interface WorkCensus {
  readonly records: ReadonlyArray<{
    readonly route: string;
    readonly address: string;
    readonly revision: number;
    readonly doc: unknown;
    readonly current: boolean;
  }>;
  readonly truncated: boolean;
}
export interface WorkAdoption {
  readonly alternative: z.infer<typeof adoptedSchema>["alternative"];
  readonly skipped: ReadonlyArray<z.infer<typeof adoptedSchema>["skipped"][number]>;
}
export type WorkPut = (
  | { readonly doc: unknown; readonly patches?: never }
  | { readonly patches: ReadonlyArray<RouteStatePatch>; readonly doc?: never }
) & {
  /** Optimistic concurrency fence against stored `revision` (0 when seeding absent Work). */
  readonly expectedRevision: number;
  /** `publish`: a host publication (a seed, a readback), not an undoable step. */
  readonly kind?: "apply" | "publish";
  readonly press?: string | null;
  readonly label?: string;
  readonly meta?: unknown;
  /** The receipt a publication belongs to. */
  readonly receipt?: string;
};
export interface WorkRetirement {
  /** Work revision the action consumed; cells edited after this revision survive untouched. */
  readonly consumedAt: number;
  /** Paths confirmed applied by verified writes. */
  readonly paths: ReadonlyArray<WorkPath>;
  /** Optional per-path value digests bound at admission; mismatched values never retire. */
  readonly valueHashes?: ReadonlyArray<Sha256 | undefined>;
  /** Action receipt id whose confirmed outcome retired these cells. */
  readonly receiptId: string;
}
/** One Save As rekey of one route's Work, compared against the source revision the caller read. */
export interface WorkMove {
  readonly route: string;
  readonly fromAddress: string;
  readonly toAddress: string;
  readonly expectedRevision: number;
}
/**
 * The write face of Work, never in `ReadR`. Every write takes the admitted `Writer` and checks its
 * run inside its own transaction (ADR 0038). Retirement is not here: only `ActionJournal`'s settle
 * transaction retires cells, atomically with the receipt.
 */
export class WorkWrite extends Context.Service<
  WorkWrite,
  {
    readonly put: (
      key: WorkKey,
      update: WorkPut,
      by: Writer,
    ) => Effect.Effect<{ readonly doc: unknown; readonly revision: number }, Refused>;
    /**
     * Publishes several Work together in one transaction: every put is fenced and checked first,
     * so one refusal writes none of them. Adoption commits its provenance in that transaction.
     */
    readonly putAll: (
      puts: ReadonlyArray<{ readonly key: WorkKey; readonly update: WorkPut }>,
      by: Writer,
      adoption?: WorkAdoption,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly key: WorkKey; readonly doc: unknown; readonly revision: number }>,
      Refused
    >;
    /** Steps an edit back (`restoreOf`; the caller's own latest step when omitted); refuses if a
     *  Revit write consumed it, a publication touched it, or its values moved since. */
    readonly undo: (
      key: WorkKey,
      by: Writer,
      options?: { readonly expectedRevision?: number; readonly restoreOf?: number },
    ) => Effect.Effect<{ readonly doc: unknown; readonly revision: number }, Refused>;
    /** One Save As: every route's Work rekeys with its lineage events, or none does. */
    readonly move: (input: {
      readonly lineages: ReadonlyArray<string>;
      readonly moves: ReadonlyArray<WorkMove>;
    }) => Effect.Effect<boolean, Refused>;
    readonly settleMove: (lineage: string) => Effect.Effect<void, Refused>;
    /** Empties every Work of retired routes, unread; their keys stay vacant (never renumbered). */
    readonly retireRoutes: (routes: ReadonlyArray<string>) => Effect.Effect<void, Refused>;
  }
>()("pe/WorkWrite") {}
/**
 * What the route registry says about a Work route: its document check (run inside every put) and
 * its schema stamp (a row under another stamp reads as absent). An unregistered route has no check
 * and stamp 1. The shell registers routes as their owners load.
 */
export class WorkRoutes extends Context.Service<
  WorkRoutes,
  {
    readonly check: (route: string, doc: unknown) => Refused | null;
    readonly schemaVersion: (route: string) => number;
    readonly register: (
      route: string,
      rules: { readonly check: (doc: unknown) => string | null; readonly schemaVersion: number },
    ) => () => void;
  }
>()("pe/WorkRoutes") {}
export interface SettingTier {
  readonly home: HomeRef;
  readonly at: ContentAddress;
  readonly sha256: Sha256 | null;
  readonly value: unknown;
  readonly problem: string | null;
}
/** Implemented by w2-homes-and-settings; the read-only face of `HomesService`. */
export class HomeRead extends Context.Service<
  HomeRead,
  {
    readonly file: (
      at: ContentAddress,
    ) => Effect.Effect<Option.Option<BlobRef & { readonly bytes: Uint8Array }>, Refused, FeedDeps>;
    readonly list: (
      under: ContentAddress,
    ) => Effect.Effect<ReadonlyArray<ContentEntry>, Refused, FeedDeps>;
    /** One owner's settings file in every tier that applies to the document, most specific first. */
    readonly tiers: (
      owner: string,
      document: DocumentKey | null,
    ) => Effect.Effect<ReadonlyArray<SettingTier>, Refused, FeedDeps>;
    readonly projectHome: (
      document: DocumentKey,
    ) => Effect.Effect<Option.Option<HomeRef>, Refused, FeedDeps>;
  }
>()("pe/HomeRead") {}
/** Freshness witnessed before native dispatch. An emitting file must still match it at commit. */
export type ObservedOpening = DocumentActTarget & { readonly version: string };

/** Read a product-declared host file. */
export class ProductFileRead extends Context.Reference<
  (key: string, args: unknown, opening?: ObservedOpening) => Effect.Effect<unknown, Refused>
>("pe/ProductFileRead", {
  defaultValue: () => (key) =>
    Effect.fail(
      new Refused({
        problem: "read.file-unavailable",
        status: 503,
        message: `Host file '${key}' is unavailable.`,
      }),
    ),
}) {}
export type ReadSource<I, O> =
  | Pick<ReadHandle<string, I, O>, "key" | "input" | "data">
  | import("./reads/registry.ts").RegisteredRead<I, O>;
/** The only door a read can open recursively. The registry supplies the executable body. */
export class NestedRead extends Context.Service<
  NestedRead,
  {
    readonly get: <I, O>(
      source: ReadSource<I, O>,
      input: I,
    ) => Effect.Effect<O, Refused, FeedDeps | RequestIdentity>;
  }
>()("pe/NestedRead") {}
/** The capabilities of a read, excluding every write service. */
export type ReadR =
  | NestedRead
  | RevitRead
  | WorkRead
  | HomeRead
  | HeavyReadCache
  | FeedDeps
  | RequestIdentity;
export interface ReadDefinition<I, O> {
  readonly key: string;
  readonly run: (input: I) => Effect.Effect<O, Refused, ReadR>;
}
/** What a shared evaluation hands every joiner, so a late joiner still gets every dep. */
export interface Flight<A> {
  readonly value: A;
  readonly deps: ReadonlyArray<FeedDep>;
  readonly inputs: ReadonlyArray<ConsumedInput>;
}
export class ReadDoor extends Context.Service<
  ReadDoor,
  {
    /** The one external read. `seq` is the last fact before evaluation; a dep moving mid-read
     *  retries, then refuses `read.refresh-needed` (409). A selection is always a retained side's
     *  saved answer, through `DesignSelectionResolver`; without one the read runs live. */
    readonly value: (request: {
      readonly read: string;
      readonly args: unknown;
      readonly selection?: SavedSelection;
    }) => Effect.Effect<StatelessRead, Refused, RequestIdentity>;
    /** A read inside a read: joins the shared flight and merges its deps into the caller's. */
    readonly nested: NestedRead["Service"]["get"];
  }
>()("pe/ReadDoor") {}

/* ── 5. w2-homes-and-settings ─────────────────────────────────────────────────────────────── */
export interface HomeWrite {
  /** Integer, strictly increasing. Undo and the timeline key on this, never on a content hash. */
  readonly seq: number;
  readonly at: ContentAddress;
  /** Null when this write removed the file. */
  readonly sha256: Sha256 | null;
  readonly priorSha256: Sha256 | null;
  readonly atMs: number;
  readonly undoneBySeq: number | null;
}
export interface HomeEdit {
  readonly at: ContentAddress;
  readonly bytes: Uint8Array | null;
  readonly expect: Expect;
}
export class HomesService extends Context.Service<
  HomesService,
  {
    /** Blob, then the `home_write` row, then `ContentStore`, then applied. A failed file step
     *  retracts its row. `bytes: null` removes. Calls `RunRegistry.assertRunAdmission` itself. */
    readonly apply: (
      edits: ReadonlyArray<HomeEdit>,
      by: Writer,
    ) => Effect.Effect<ReadonlyArray<HomeWrite>, Refused>;
    /** File first: applies the edits, then runs `then`. If `then` fails the edits are undone and the
     *  failure says which files changed and which were restored; it never claims nothing changed. */
    readonly applyThen: <A, R>(
      edits: ReadonlyArray<HomeEdit>,
      then: Effect.Effect<A, Refused, R>,
      by: Writer,
    ) => Effect.Effect<
      { readonly writes: ReadonlyArray<HomeWrite>; readonly result: A },
      Refused,
      R
    >;
    /** Restores the bytes before write `seq` as a new write. Refuses `home.conflict` if the file moved since. */
    readonly undo: (seq: number, by: Writer) => Effect.Effect<HomeWrite, Refused>;
    readonly history: (under: ContentAddress) => Effect.Effect<ReadonlyArray<HomeWrite>>;
  }
>()("pe/HomesService") {}
