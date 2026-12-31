import type { OpenFence as SdkOpenFence } from "@positive-energy/sdk-client/protocol";
import type { TimelinePart } from "./journal/work-timeline.ts";
import type { z } from "zod";
import type { ProjectBinding } from "./fleet/wire.ts";
import type { Safety } from "@pe/host-contracts/agent";
import type { CatalogReadKey, ReadHandle } from "@pe/host-contracts/agent/handle";
import type {
  ActionReceipt,
  adoptedSchema,
  Address,
  Caller,
  Claim,
  Consumed,
  DecisionsReading,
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
  WorkProblem,
} from "@pe/host-contracts/agent";
import type { ConsumedInputs, SavedSelection, WorkInputRef } from "./selection/schema.ts";
import { everyRefusalCode, type NextMove } from "@pe/host-contracts/agent";
import { Context, Effect, type Option, Schema, type Stream } from "effect";

import type {
  AgentRunRef,
  AttemptOutcome,
  BlobRef,
  ContentAddress,
  ContentEntry,
  ContentFolder,
  Expect,
  HomeRef,
  RequestIdentity,
  RevitSessionRef,
  RunLifecycle,
  Sha256,
  Writer,
} from "./ports.ts";

type InternalReadKey = {
  [K in CatalogReadKey]: Safety[K] extends { internal: true } ? K : never;
}[CatalogReadKey];
type NativeVia<K extends CatalogReadKey> = NativeViaTable[K];
type NativeViaTable = {
  [K in CatalogReadKey]: K extends InternalReadKey ? string : string | null;
};

export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  problem: Schema.Literals(everyRefusalCode),
  next: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("use"),
      target: Schema.String as Schema.Codec<Extract<NextMove, { kind: "use" }>["target"]>,
    }),
    ...(["again", "person", "internal"] as const).map((kind) =>
      Schema.Struct({ kind: Schema.Literal(kind) }),
    ),
  ]),
  message: Schema.String,
  status: Schema.Number,
  mayHaveRun: Schema.optionalKey(Schema.Literal(true)),
  result: Schema.optionalKey(Schema.Unknown),
}) {}

export const provesNeverSent = (
  refusal: Pick<Refused, "mayHaveRun">,
  resentFrom: string | undefined,
) => !refusal.mayHaveRun && resentFrom === undefined;

export interface FleetDocument {
  readonly sessionId: string;
  readonly act: DocumentActTarget;
  readonly sdkFence?: SdkOpenFence;
  readonly title: string;
  readonly isActive: boolean;
  readonly changeRevision: number;
  readonly source: DocumentKey;
  readonly connection?: string;
  readonly isFamilyDocument?: boolean;
  readonly address?: Address | null;
  readonly projectHome?: string | null;
  readonly projectBinding?: ProjectBinding;
  readonly path?: string | null;
  readonly centralPath?: string | null;
  readonly persistence?: "cloud" | "local-workshared" | "local" | "unsaved" | null;
  readonly window?: "windowed" | "headless" | null;
  readonly isModified?: boolean;
  readonly hosts?: ReadonlyArray<DocumentKey>;
}
export interface FleetRoster {
  readonly sessions: ReadonlyArray<RevitSessionRef>;
  readonly documents: ReadonlyArray<FleetDocument>;
  readonly lineage?: ReadonlyArray<DocumentLineageEvent>;
  readonly complete: boolean;
}
export type FleetEvent =
  | { readonly type: "roster"; readonly roster: FleetRoster }
  | { readonly type: "document-changed"; readonly document: FleetDocument }
  | { readonly type: "session-ended"; readonly sessionId: string };
export interface Attempt {
  readonly snapshotRevision?: number;
  readonly requestId: string;
  readonly intentSha: Sha256;
  readonly sessionId: string;
  readonly key: string;
  readonly body: unknown;
  readonly reviewed?: DocumentMark;
  readonly reviewedSince?: number;
  readonly target: DocumentActTarget | null;
  readonly via: string | null;
}
export type ReportedOpening =
  | { readonly ranOn: DocumentActTarget; readonly ranOnMalformed?: never }
  | { readonly ranOn: null; readonly ranOnMalformed?: true };

export type Dispatched = ReportedOpening & {
  readonly outcome: AttemptOutcome;
  readonly evidence: BlobRef | null;
};
export class RevitFleet extends Context.Service<
  RevitFleet,
  {
    readonly roster: Effect.Effect<FleetRoster>;
    readonly events: Stream.Stream<FleetEvent>;
    readonly queueChanges?: Stream.Stream<void>;
    readonly isQueued?: (id: string) => boolean;
    readonly dispatch: (attempt: Attempt) => Effect.Effect<Dispatched>;
    readonly opState: (sessionId: string, requestId: string) => Effect.Effect<Dispatched>;
    readonly cancel: (requestId: string) => Effect.Effect<void>;
  }
>()("pe/RevitFleet") {}
export type RevitReadArgs<K extends CatalogReadKey> = NativeArgs<K> & {
  readonly via: NativeVia<K>;
  readonly share?: true;
};
export class RevitRead extends Context.Service<
  RevitRead,
  {
    readonly native: <K extends CatalogReadKey>(
      key: K,
      args: RevitReadArgs<K>,
    ) => Effect.Effect<NativeValue<K>, Refused, FeedDeps | RequestIdentity>;
    readonly documents: Effect.Effect<ReadonlyArray<FleetDocument>, never, FeedDeps>;
  }
>()("pe/RevitRead") {}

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
  readonly proof?: import("@pe/host-contracts/agent").CellProof;
}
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
  readonly retirementCells?: readonly RetirementCellSpec[];
  readonly prepared: P;
  readonly claims: ReadonlyArray<Claim>;
  readonly consumes: ReadonlyArray<Consumed>;
  readonly footprint: Footprint;
  readonly target?: ExecutionTarget;
  readonly previewRef?: string;
  readonly extraSuggestionsWaiting?: number;
}
export interface StepRunner {
  readonly native: (step: {
    readonly key: string;
    readonly sessionId: string;
    readonly body: unknown;
    readonly target: DocumentActTarget | null;
    readonly requestId?: string;
    readonly via?: string | null;
    readonly cells?: readonly RetirementCellSpec[];
  }) => Effect.Effect<StepDispatched, Refused>;
  readonly contributed: (step: {
    readonly kind: string;
    readonly key: string;
    readonly input: unknown;
    readonly requestId?: string;
    readonly cells?: readonly RetirementCellSpec[];
  }) => Effect.Effect<StepDispatched, Refused>;
  readonly retire: (
    cells: readonly RetirementCellSpec[],
    evidence: WriteEvidence,
  ) => Effect.Effect<void, Refused>;
}
export interface StepRecovery extends Pick<StepRunner, "retire"> {
  readonly opState: (sessionId: string, requestId: string) => Effect.Effect<Dispatched, Refused>;
  readonly contributedOpState: (
    kind: string,
    requestId: string,
  ) => Effect.Effect<Dispatched, Refused>;
}
export interface CommandRunResult {
  readonly stagedPlan?: import("@pe/host-contracts/agent").StagedPlan;
  readonly result?: unknown;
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
    readonly recover: (
      id: string,
      intentSha: Sha256,
      caller: Caller,
      options?: {
        readonly resent?: boolean;
        readonly sentAt?: string;
      },
    ) => Effect.Effect<ActionReceipt | null, Refused>;
    readonly wait: (id: string) => Effect.Effect<ActionReceipt, Refused>;
    readonly read: BindContext["readReceipts"];
    readonly cancel: (
      id: string,
      by: Writer,
    ) => Effect.Effect<{ readonly receipt: ActionReceipt; readonly signalled: boolean }, Refused>;
    readonly cancelRun: (run: AgentRunRef) => Effect.Effect<number>;
    readonly reconcile: (sessionId?: string) => Effect.Effect<void>;
  }
>()("pe/ActionJournal") {}
export class RunRegistry extends Context.Service<
  RunRegistry,
  {
    readonly open: (
      run: AgentRunRef,
      ancestors: ReadonlyArray<AgentRunRef>,
      stopRequested: boolean,
    ) => Effect.Effect<void>;
    readonly apply: (event: RunLifecycle) => Effect.Effect<void>;
    readonly onStop?: (caller: Caller, stop: () => void) => () => void;
    readonly assertRunAdmission: (
      caller: Caller,
      admissionId?: string,
    ) => Effect.Effect<void, Refused>;
  }
>()("pe/RunRegistry") {}

export interface CacheKey {
  readonly kind: string;
  readonly scope: string;
  readonly digest: Sha256;
}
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
    readonly putVerified: (
      key: CacheKey,
      sha256: Sha256,
      bytes: Uint8Array,
    ) => Effect.Effect<void, Refused>;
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
    readonly latest: <A>(
      kind: string,
      scope: string,
      codec: CacheCodec<A>,
    ) => Effect.Effect<Option.Option<Cached<A> & { readonly digest: Sha256 }>>;
    readonly invalidateScope: (scope: string, kind?: string) => Effect.Effect<number>;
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
  readonly basisId: string | null;
  readonly openingGap?: WireHistoryPoint["openingGap"];
  readonly reason:
    | { readonly kind: "captured" }
    | { readonly kind: "write"; readonly receipt: string }
    | { readonly kind: "restore"; readonly from: string };
}
export interface Publication {
  readonly read: string;
  readonly argsKey: string;
  readonly answer: StatelessRead;
  readonly inputs: ConsumedInputs;
}
export interface CapturedWork extends WorkInputRef {
  readonly doc: unknown;
}
export interface PointGap {
  readonly role: "publication" | "work" | "consumed-work";
  readonly reason: "missing" | "corrupt";
  readonly subject: string;
}
export interface PointView {
  readonly point: HistoryPoint;
  readonly publications: ReadonlyArray<Publication>;
  readonly work: ReadonlyArray<CapturedWork>;
  readonly observedThrough: number;
  readonly pinnedThrough: number;
  readonly gaps: ReadonlyArray<PointGap>;
}
export class CheckpointHistory extends Context.Service<
  CheckpointHistory,
  {
    readonly keep: (
      document: DocumentKey,
      publication: Publication,
      retained: ReadonlyArray<Uint8Array>,
    ) => Effect.Effect<void>;
    readonly withdraw: (
      document: DocumentKey,
      read: string,
      argsKey: string,
    ) => Effect.Effect<void>;
    readonly settled: Effect.Effect<void>;
    readonly record: (
      document: DocumentKey,
      reason: HistoryPoint["reason"],
    ) => Effect.Effect<HistoryPoint, Refused>;
    readonly list: (document: DocumentKey) => Effect.Effect<ReadonlyArray<HistoryPoint>>;
    readonly stopped: (document: DocumentKey) => Effect.Effect<Option.Option<string>>;
    readonly at: (pointId: string) => Effect.Effect<Option.Option<PointView>>;
    readonly consumedWork: (ref: WorkInputRef) => Effect.Effect<Option.Option<unknown>>;
  }
>()("pe/CheckpointHistory") {}

export interface ConsumedInput {
  readonly ref: WorkInputRef;
  readonly bytes: Uint8Array;
}
export class FeedDeps extends Context.Service<
  FeedDeps,
  {
    readonly record: (dep: FeedDep) => Effect.Effect<void>;
    readonly consume: (input: ConsumedInput) => Effect.Effect<void>;
  }
>()("pe/FeedDeps") {}
export interface WorkReading {
  readonly doc: unknown;
  readonly problems: readonly WorkProblem[];
}
export class WorkRead extends Context.Service<
  WorkRead,
  {
    readonly get: (
      key: WorkKey,
    ) => Effect.Effect<
      WorkReading & { readonly stored: unknown; readonly revision: number },
      Refused,
      FeedDeps
    >;
    readonly history: (key: WorkKey) => Effect.Effect<ReadonlyArray<WorkEdit>, Refused, FeedDeps>;
    readonly timeline: (
      keys: readonly WorkKey[],
      author: string | null,
      home?: TimelinePart,
    ) => Effect.Effect<TimelinePart, Refused>;
    readonly list: Effect.Effect<WorkCensus, Refused>;
    readonly landedMoves: Effect.Effect<ReadonlyArray<string>, Refused>;
  }
>()("pe/WorkRead") {}
export interface WorkCensus {
  readonly records: ReadonlyArray<{
    readonly route: string;
    readonly address: string;
    readonly revision: number;
    readonly doc: unknown;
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
  readonly expectedRevision: number;
  readonly kind?: "apply" | "publish";
  readonly press?: string | null;
  readonly label?: string;
  readonly meta?: unknown;
  readonly receipt?: string;
};
export interface WorkRetirement {
  readonly consumedAt: number;
  readonly paths: ReadonlyArray<WorkPath>;
  readonly valueHashes: ReadonlyArray<Sha256>;
  readonly receiptId: string;
}
export interface WorkMove {
  readonly route: string;
  readonly fromAddress: string;
  readonly toAddress: string;
  readonly expectedRevision: number;
}
export interface WorkRestore {
  readonly key: WorkKey;
  readonly expectedRevision?: number;
  readonly revisions?: readonly number[];
  readonly inverse?: readonly RouteStatePatch[];
}
export class WorkWrite extends Context.Service<
  WorkWrite,
  {
    readonly put: (
      key: WorkKey,
      update: WorkPut,
      by: Writer,
    ) => Effect.Effect<{ readonly doc: unknown; readonly revision: number }, Refused>;
    readonly putAll: (
      puts: ReadonlyArray<{ readonly key: WorkKey; readonly update: WorkPut }>,
      by: Writer,
      adoption?: WorkAdoption,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly key: WorkKey; readonly doc: unknown; readonly revision: number }>,
      Refused
    >;
    readonly undo: (
      key: WorkKey,
      by: Writer,
      options?: {
        readonly expectedRevision?: number;
        readonly restoreOf?: number;
        readonly inverse?: readonly RouteStatePatch[];
      },
    ) => Effect.Effect<{ readonly doc: unknown; readonly revision: number }, Refused>;
    readonly undoAll: (
      restores: ReadonlyArray<WorkRestore>,
      by: Writer,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly key: WorkKey; readonly doc: unknown; readonly revision: number }>,
      Refused
    >;
    readonly move: (input: {
      readonly lineages: ReadonlyArray<string>;
      readonly moves: ReadonlyArray<WorkMove>;
    }) => Effect.Effect<boolean, Refused>;
    readonly settleMove: (lineage: string) => Effect.Effect<void, Refused>;
    readonly retireRoutes: (routes: ReadonlyArray<string>) => Effect.Effect<void, Refused>;
  }
>()("pe/WorkWrite") {}
export class WorkRoutes extends Context.Service<
  WorkRoutes,
  {
    readonly check: (route: string, doc: unknown, prior?: unknown) => Refused | null;
    readonly read: (route: string, doc: unknown) => WorkReading;
    readonly defaults: (route: string) => unknown;
    readonly register: (route: string, rules: WorkRouteRules) => () => void;
    readonly derive: (lookup: (route: string) => WorkRouteRules | undefined) => void;
  }
>()("pe/WorkRoutes") {}
export type WorkRouteRules = {
  readonly problems: (doc: unknown) => readonly WorkProblem[];
  readonly defaults?: () => unknown;
  readonly closed?: string;
};
export interface SettingTier {
  readonly home: HomeRef;
  readonly at: ContentAddress;
  readonly sha256: Sha256 | null;
  readonly value: unknown;
  readonly problem: string | null;
}
export class HomeRead extends Context.Service<
  HomeRead,
  {
    readonly file: (
      at: ContentAddress,
    ) => Effect.Effect<Option.Option<BlobRef & { readonly bytes: Uint8Array }>, Refused, FeedDeps>;
    readonly folders: (
      under: ContentAddress,
    ) => Effect.Effect<readonly ContentFolder<Refused, FeedDeps>[], Refused, FeedDeps>;
    readonly list: (
      under: ContentAddress,
    ) => Effect.Effect<ReadonlyArray<ContentEntry>, Refused, FeedDeps>;
    readonly tiers: (
      owner: string,
      document: DocumentKey | null,
    ) => Effect.Effect<ReadonlyArray<SettingTier>, Refused, FeedDeps>;
    readonly projectHome: (
      document: DocumentKey,
    ) => Effect.Effect<Option.Option<HomeRef>, Refused, FeedDeps>;
    readonly decisions: (document: DocumentKey) => Effect.Effect<DecisionsReading, never, FeedDeps>;
  }
>()("pe/HomeRead") {}
export type ObservedOpening = DocumentActTarget & { readonly version: string };

export class ProductFileRead extends Context.Reference<
  (key: string, args: unknown, opening?: ObservedOpening) => Effect.Effect<unknown, Refused>
>("pe/ProductFileRead", {
  defaultValue: () => (key) =>
    Effect.fail(
      new Refused({
        next: { kind: "again" },
        problem: "read.file-unavailable",
        status: 503,
        message: `Host file '${key}' is unavailable.`,
      }),
    ),
}) {}
export type ReadSource<I, O> =
  | Pick<ReadHandle<string, I, O>, "key" | "input" | "data">
  | import("./reads/registry.ts").RegisteredRead<I, O>;
export class NestedRead extends Context.Service<
  NestedRead,
  {
    readonly get: <I, O>(
      source: ReadSource<I, O>,
      input: I,
    ) => Effect.Effect<O, Refused, FeedDeps | RequestIdentity>;
  }
>()("pe/NestedRead") {}
export type ReadR =
  | import("./readings/index.ts").Readings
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
export interface Flight<A> {
  readonly value: A;
  readonly deps: ReadonlyArray<FeedDep>;
  readonly inputs: ReadonlyArray<ConsumedInput>;
}
export class ReadDoor extends Context.Service<
  ReadDoor,
  {
    readonly value: (request: {
      readonly read: string;
      readonly args: unknown;
      readonly selection?: SavedSelection;
    }) => Effect.Effect<StatelessRead, Refused, RequestIdentity>;
    readonly nested: NestedRead["Service"]["get"];
  }
>()("pe/ReadDoor") {}

export interface HomeWrite {
  readonly seq: number;
  readonly at: ContentAddress;
  readonly sha256: Sha256 | null;
  readonly priorSha256: Sha256 | null;
  readonly atMs: number;
  readonly undoneBySeq: number | null;
}
export interface HomeEdit {
  readonly at: ContentAddress;
  readonly bytes: Uint8Array | null;
  readonly expect: Expect;
  readonly admissionId?: string;
}
export class HomesService extends Context.Service<
  HomesService,
  {
    readonly apply: (
      edits: ReadonlyArray<HomeEdit>,
      by: Writer,
    ) => Effect.Effect<ReadonlyArray<HomeWrite>, Refused>;
    readonly applyThen: <A, R>(
      edits: ReadonlyArray<HomeEdit>,
      then: Effect.Effect<A, Refused, R>,
      by: Writer,
    ) => Effect.Effect<
      { readonly writes: ReadonlyArray<HomeWrite>; readonly result: A },
      Refused,
      R
    >;
    readonly undo: (seq: number, by: Writer) => Effect.Effect<HomeWrite, Refused>;
    readonly history: (under: ContentAddress) => Effect.Effect<ReadonlyArray<HomeWrite>>;
  }
>()("pe/HomesService") {}
