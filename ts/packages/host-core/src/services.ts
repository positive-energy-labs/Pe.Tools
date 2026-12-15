import type { Safety } from "@pe/host-contracts/agent";
import type { CatalogReadKey, ReadHandle } from "@pe/host-contracts/agent/handle";
// @pe/host-core/src/services.ts — the inter-slice contract. Tags and types only: no Layer, no body.
// Each tag names its ONE owning slice; every other slice only consumes it. Owners add `static layer`
// in their own folder (`fleet/`, `journal/`, `cache/`, `history/`, `reads/`, `homes/`), never here.
import type {
  ActionReceipt,
  Address,
  Caller,
  Claim,
  Consumed,
  DocumentActTarget,
  DocumentKey,
  DocumentLineageEvent,
  ExecutionTarget,
  FeedDep,
  OpenFence,
  Footprint,
  NativeArgs,
  NativeValue,
  RouteStatePatch,
  StatelessRead,
  WorkEdit,
  WorkKey,
  WorkPath,
} from "@pe/host-contracts/agent";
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
  /** Whether Revit got the call. Only "no" lets a door claim never-sent: a refusal that does not
   *  know (absent) claims nothing, so a failure after dispatch can never pass as unsent (SCT-75). */
  dispatched: Schema.optionalKey(Schema.Literals(["no", "yes", "unknown"])),
}) {}

/** Certifies a producer's own unmarked refusal, raised in `bind` before anything is sent; any
 *  dispatch fact the refusal already carries is kept. */
export const unsent = (refusal: Refused): Refused => {
  const { problem, status, message, dispatched } = refusal;
  return dispatched ? refusal : new Refused({ problem, status, message, dispatched: "no" });
};

/** Only a refusal that proves nothing was sent is never-sent. */
export const neverSent = ({ dispatched }: Pick<Refused, "dispatched">): boolean =>
  dispatched === "no";

/* ── 1. w2-revit-fleet ────────────────────────────────────────────────────────────────────── */
export interface FleetDocument {
  readonly sessionId: string;
  readonly act: DocumentActTarget;
  readonly title: string;
  readonly isActive: boolean;
  readonly changeRevision: number;
  readonly isFamilyDocument?: boolean;
  readonly address?: Address | null;
  readonly projectHome?: string | null;
  readonly path?: string | null;
  readonly centralPath?: string | null;
  readonly persistence?: "cloud" | "local-workshared" | "local" | "unsaved" | null;
  readonly window?: "windowed" | "headless" | null;
  readonly isModified?: boolean;
}
export interface FleetRoster {
  readonly sessions: ReadonlyArray<RevitSessionRef>;
  readonly documents: ReadonlyArray<FleetDocument>;
  /** Attested Save As / key-epoch lineage events observed across connected sessions. */
  readonly lineage?: ReadonlyArray<DocumentLineageEvent>;
  /** False while some Revit process is unreadable: absence is then not evidence of death. */
  readonly complete: boolean;
  /** Set (with `complete: false`) while a discovered Revit process may be missing from `sessions`:
   *  discovery cannot read every process, or the fleet is still stopping/starting sessions to match
   *  discovery (a replacement not yet registered). A known session's lost stream alone leaves it unset. */
  readonly discoveryIncomplete?: true;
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
  readonly target: DocumentActTarget | null;
  /** Derived command provenance forwarded on `/op` for `Internal == true` ops (`null` for direct `/call`; `RevitRead.native` forwards its caller's `via`). */
  readonly via: string | null;
}
/** Only a decoded wire target confirms an opening. An explicit invalid field survives as malformed. */
export type ReportedOpening =
  | { readonly ranOn: DocumentActTarget; readonly ranOnMalformed?: never }
  | { readonly ranOn: null; readonly ranOnMalformed?: true };

export type Dispatched = ReportedOpening & {
  /** Matched, pre-admission unknown-key refusal on the private evidence probe only. */
  readonly probeUnavailable?: true;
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
    readonly roster: Effect.Effect<FleetRoster, never, FeedDeps>;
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
  }
>()("pe/HeavyReadCache") {}
export interface HistoryPoint {
  readonly id: string;
  readonly document: DocumentKey;
  readonly seq: number;
  readonly atMs: number;
  readonly reason:
    | { readonly kind: "captured" }
    | { readonly kind: "write"; readonly receipt: string }
    | { readonly kind: "restore"; readonly from: string };
}
/** One answer a surface took, exactly as `ReadDoor` gave it. */
export interface Publication {
  readonly read: string;
  readonly argsKey: string;
  readonly answer: StatelessRead;
}
export class CheckpointHistory extends Context.Service<
  CheckpointHistory,
  {
    /** Off the read path: returns once queued, never delays or fails the live answer. */
    readonly keep: (document: DocumentKey, publication: Publication) => Effect.Effect<void>;
    /** Seals what was kept, plus the document's Work, into a point. */
    readonly record: (
      document: DocumentKey,
      reason: HistoryPoint["reason"],
    ) => Effect.Effect<HistoryPoint, Refused>;
    readonly list: (document: DocumentKey) => Effect.Effect<ReadonlyArray<HistoryPoint>>;
    /** Stored answers only: nothing is re-read from Revit or a home. */
    readonly at: (pointId: string) => Effect.Effect<
      Option.Option<{
        readonly point: HistoryPoint;
        readonly publications: ReadonlyArray<Publication>;
        readonly work: ReadonlyArray<{
          readonly key: WorkKey;
          readonly revision: number;
          readonly doc: unknown;
        }>;
      }>
    >;
  }
>()("pe/CheckpointHistory") {}

/* ── 4. w2-read-door-and-products ─────────────────────────────────────────────────────────── */
/** Provided by `ReadDoor` around each evaluation. Leaf services call it; product code never does. */
export class FeedDeps extends Context.Service<
  FeedDeps,
  { readonly record: (dep: FeedDep) => Effect.Effect<void> }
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
/** A document by key, or as the caller named it: key, and optionally its session and exact fence. */
export type SettingsDocument =
  | DocumentKey
  | { readonly key: DocumentKey; readonly session?: string; readonly fence?: OpenFence };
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
      document: SettingsDocument | null,
    ) => Effect.Effect<ReadonlyArray<SettingTier>, Refused, FeedDeps>;
    readonly projectHome: (
      document: SettingsDocument,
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
}
export class ReadDoor extends Context.Service<
  ReadDoor,
  {
    /** The one external read. `seq` is the last fact before evaluation; a dep moving mid-read
     *  retries, then refuses `read.refresh-needed` (409). `at` answers from `CheckpointHistory`. */
    readonly value: (request: {
      readonly read: string;
      readonly args: unknown;
      readonly at?: string;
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
