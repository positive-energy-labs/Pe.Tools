import { z } from "zod";
import { nativeRequestSchema, nativeResponseSchema } from "./native-schemas.ts";
import {
  buildReceiptSchema,
  placementBuildInputSchema,
  type BuildReceipt,
} from "./build-receipt.ts";
import { Schema } from "effect";
import { hostOpCatalog } from "../generated/host-catalog.generated.ts";
import {
  hostOpSafety,
  type HostOps,
  type RevitDetailSpaceScene,
  type SpaceReplayQuestionContract,
  type SpaceReplayResponseContract,
} from "../generated/host-ops.generated.ts";
import {
  bridgeDocumentSnapshotSchema,
  hostRuntimeAssemblyDataSchema,
  type HostOperationDefinition,
} from "./contracts/index.ts";
import {
  alternativeAdoptRequestSchema,
  alternativeAdoptResultSchema,
  alternativeEditRequestSchema,
  alternativeForkRequestSchema,
  alternativeGetRequestSchema,
  alternativeListRequestSchema,
  alternativeListSchema,
  alternativeViewSchema,
} from "./agent/design-alternatives.ts";
import { bridgeDocumentLineageEventSchema } from "./contracts/session-contracts.ts";
import { contractSchema, schemaJsonOf } from "./contract-schemas.ts";
import { spaceQuestionExamples } from "./space-questions.ts";

export type HostOperationKey = keyof HostOps;

type NoRequest = Record<string, never> | undefined;
type SchemaType<T extends Schema.Schema<any>> = Schema.Schema.Type<T>;

const spaceBasisSchema = Schema.Struct({
  key: Schema.String,
  source: Schema.String,
  fence: Schema.Struct({
    incarnationId: Schema.String,
    openId: Schema.String,
    keyEpoch: Schema.Number,
  }),
  revision: Schema.Number,
});

const uuid = Schema.String.check(Schema.isUUID());
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const alternativeSelector = Schema.Struct({
  id: uuid,
  revision: count,
});
const proposalExclusions = Schema.optional(Schema.Array(Schema.String));
type SpaceQuestion = SpaceReplayQuestionContract.SpaceReplayQuestion;
const spaceQuestionSchema = contractSchema<SpaceQuestion>(
  "SpaceReplayQuestion",
  spaceQuestionExamples,
);
const spaceQueryRequestSchema = Schema.Struct({
  documentKey: Schema.optional(Schema.String).annotate({
    description:
      "The model to ask about. Alone, it asks the model as it is now: open in Revit, Pe reads what the question needs and reuses what it already read at this exact model state; closed, Pe answers from the newest capture it kept and says so in asOf.",
  }),
  observationId: Schema.optional(Schema.String).annotate({
    description:
      "One exact kept capture, from an earlier answer's provenance.observationId. Never reads Revit.",
  }),
  observationIds: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "The exact set of kept captures a picture was drawn from (provenance.observationIds). Not with observationId or alternative.",
  }),
  basis: Schema.optional(spaceBasisSchema).annotate({
    description:
      "One exact model state (opening and revision), from an earlier answer's provenance.basis. Never reads Revit.",
  }),
  intent: Schema.optional(Schema.Literals(["saved", "analysis"])).annotate({
    description:
      "Only while a History point is viewed: saved returns the answer recorded at that point or refuses; analysis asks a new question over that point's evidence.",
  }),
  alternative: Schema.optional(
    Schema.Struct({
      ...alternativeSelector.fields,
      rehearsal: Schema.optional(uuid),
    }),
  ).annotate({
    description:
      "Ask about an unbuilt design alternative instead of the model: its base point plus its proposals at this revision. rehearsal (a run id from rehearsal.run) reads what Revit captured inside that rehearsal instead.",
  }),
  question: spaceQuestionSchema,
});

const syncId = (which: string) =>
  `The ${which} sync: id of a row with source "sync" in route:reads.value { read: "shell.activity", args: { fromMs, toMs } }, or target.id of a document-sync event in route:reads.value { read: "shell.timeline", args: { document } }.`;
const syncCompareRequestSchema = Schema.Struct({
  before: Schema.String.annotate({ description: syncId("earlier") }),
  after: Schema.String.annotate({ description: syncId("later") }),
});
const syncElementSchema = Schema.Struct({ uniqueId: Schema.String, elementId: Schema.Number });
const syncBoxSchema = Schema.NullOr(
  Schema.Struct({
    minX: Schema.Number,
    minY: Schema.Number,
    minZ: Schema.Number,
    maxX: Schema.Number,
    maxY: Schema.Number,
    maxZ: Schema.Number,
  }),
);
const syncMoveSchema = Schema.Struct({
  ...syncElementSchema.fields,
  from: syncBoxSchema.annotate({
    description: "The box around it at the earlier sync, model coordinates in feet.",
  }),
  to: syncBoxSchema.annotate({
    description:
      "The box around it at the later sync. Equal sizes: to minus from is how far it moved.",
  }),
});
const syncCompareResultSchema = Schema.Struct({
  status: Schema.Literals(["compared", "gap"]),
  afterSource: Schema.NullOr(Schema.String),
  arrived: Schema.Array(syncElementSchema),
  departed: Schema.Array(syncElementSchema),
  moved: Schema.Array(syncMoveSchema),
  changed: Schema.Array(syncElementSchema),
  unchanged: Schema.Number,
  gaps: Schema.Array(
    Schema.Struct({
      occurrenceId: Schema.String,
      at: Schema.NullOr(Schema.String),
      reason: Schema.String,
    }),
  ),
});

const spaceQueryCommon = {
  status: Schema.Literals(["answered", "gap"]).annotate({
    description:
      "answered: read answer. gap: nothing was answered; gap.kind and gap.reason say why and what to do.",
  }),
  asOf: Schema.Literals(["now", "last-capture", "chosen"]).annotate({
    description:
      "How fresh the evidence is. now: checked against the model open in Revit at this moment. last-capture: the model is not open, so this is the newest capture Pe kept, read at provenance.observedAt; anything changed since is not in it. chosen: the capture, model state, History point or alternative the request named.",
  }),
  liveSession: Schema.Null,
  provenance: Schema.NullOr(
    Schema.Struct({
      observationId: Schema.String,
      observationIds: Schema.Array(Schema.String),
      observedAt: Schema.String.annotate({
        description: "When this evidence was read from Revit.",
      }),
      basis: spaceBasisSchema,
      ruleVersion: Schema.NullOr(Schema.String),
      sources: Schema.NullOr(Schema.Array(Schema.Unknown)),
      proposalExclusions,
    }),
  ),
  gap: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  selection: Schema.Union([
    Schema.Struct({
      origin: Schema.Literal("observed"),
      alternative: Schema.Null,
      intent: Schema.Literals(["saved", "analysis", "live"]),
      point: Schema.NullOr(Schema.String),
      laterEvidence: Schema.Array(Schema.String),
    }),
    Schema.Struct({
      origin: Schema.Literal("proposed"),
      alternative: Schema.Struct({
        ...alternativeSelector.fields,
        proposalsSha256: Schema.NullOr(Schema.String),
      }),
      intent: Schema.Literal("analysis"),
      point: Schema.String,
      laterEvidence: Schema.Array(Schema.String),
    }),
    Schema.Struct({
      origin: Schema.Literal("rehearsed"),
      alternative: Schema.Struct({
        ...alternativeSelector.fields,
        run: Schema.String,
        recipeSha256: Schema.String,
      }),
      intent: Schema.Literal("analysis"),
      point: Schema.Null,
      laterEvidence: Schema.Array(Schema.String),
    }),
  ]),
};
const spaceSceneAnswer = Schema.declare(
  (
    u: unknown,
  ): u is {
    readonly artifact: RevitDetailSpaceScene.Res.Response;
    readonly omissions: ReadonlyArray<RevitDetailSpaceScene.Artifact.CoverageGap>;
  } => typeof u === "object" && u !== null && "artifact" in u && "omissions" in u,
);
type SpaceResponse = SpaceReplayResponseContract.SpaceReplayResponse;
const spaceAnswerOf = <K extends Exclude<SpaceQuestion["kind"], "scene">>(
  kind: K,
  record: string,
) =>
  Schema.Struct({
    ...spaceQueryCommon,
    kind: Schema.Literal(kind),
    answer: Schema.NullOr(contractSchema<NonNullable<SpaceResponse[K]>>(record)),
  });
const spaceQueryResultSchema = Schema.Union([
  Schema.Struct({
    ...spaceQueryCommon,
    kind: Schema.Literal("scene"),
    answer: Schema.NullOr(spaceSceneAnswer),
  }),
  spaceAnswerOf("route", "RouteAnswer"),
  spaceAnswerOf("clearance", "SweepAnswer"),
  spaceAnswerOf("containment", "PointContainmentAnswer"),
  spaceAnswerOf("corridor", "CorridorQueryAnswer"),
  spaceAnswerOf("census", "CensusAnswer"),
  spaceAnswerOf("slice", "SliceAnswer"),
  spaceAnswerOf("probe", "ProbeAnswer"),
  spaceAnswerOf("sweep", "SweepAnswer"),
]);

const workKeyShape = Schema.Union([
  Schema.Struct({
    binding: Schema.Literal("document"),
    route: Schema.String,
    target: Schema.String,
  }),
  Schema.Struct({
    binding: Schema.Literal("file"),
    route: Schema.String,
    file: Schema.Struct({ home: Schema.String, path: Schema.String }),
  }),
]);
const workPath = Schema.Array(Schema.Union([Schema.String, Schema.Number]));
const sideGap = { subject: Schema.String, reason: Schema.String };
const sideGapSchema = Schema.Union([
  Schema.Struct({
    ...sideGap,
    kind: Schema.Literals(["ambiguous-opening", "stale-opening"]),
    openings: Schema.Array(spaceBasisSchema.fields.fence),
  }),
  Schema.Struct(sideGap),
]);

const compareSideSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("point"),
    pointId: Schema.NonEmptyString.annotate({
      description:
        'A saved History point: target.id of a history-point event in route:reads.value { read: "shell.timeline", args: { document } }.',
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("alternative"),
    alternativeId: uuid.annotate({
      description: "alternativeId from op:alternatives.list or op:alternatives.fork.",
    }),
    revision: Schema.optional(count),
  }),
  Schema.Struct({ kind: Schema.Literal("live"), document: Schema.optional(Schema.String) }),
]);
const decisionCompareRequestSchema = Schema.Struct({
  document: Schema.String,
  left: compareSideSchema,
  right: compareSideSchema,
  question: Schema.optional(spaceQuestionSchema),
});
const rehearsalStateSchema = Schema.Literals(["confirmed", "cancelled", "refused", "incident"]);
const compareViewSchema = Schema.Struct({
  side: Schema.Struct({
    selection: compareSideSchema,
    label: Schema.String,
    origin: Schema.Literals(["observed", "proposed"]),
    rehearsalStanding: Schema.NullOr(rehearsalStateSchema),
    document: Schema.String,
    pointId: Schema.NullOr(Schema.String),
    alternative: Schema.NullOr(
      Schema.Struct({
        id: uuid,
        name: Schema.String,
        revision: count,
        latest: count,
        basePointId: Schema.String,
      }),
    ),
    basisId: Schema.NullOr(Schema.String),
    atMs: count,
    gaps: Schema.Array(sideGapSchema),
  }),
  work: Schema.Array(
    Schema.Struct({
      key: workKeyShape,
      revision: Schema.NullOr(count),
      sha256: Schema.String,
      doc: Schema.Unknown,
    }),
  ),
  pins: Schema.Array(Schema.Struct({ pin: Schema.Unknown, gaps: Schema.Array(Schema.Unknown) })),
  scheduleReadings: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      state: Schema.Literals(["verified", "missing", "corrupt"]),
    }),
  ),
  rehearsals: Schema.Array(
    Schema.Struct({
      run: uuid,
      state: rehearsalStateSchema,
      claimed: rehearsalStateSchema,
      reason: Schema.NullOr(Schema.String),
      method: Schema.NullOr(Schema.Literal("in-place")),
      recipeSha256: Schema.String,
      systems: Schema.Array(Schema.Unknown),
      restorationConfirmed: Schema.Boolean,
      observationId: Schema.NullOr(Schema.String),
      recordedMs: count,
      answering: Schema.Boolean,
    }),
  ),
  spatialAnswer: Schema.NullOr(spaceQueryResultSchema),
});
const decisionCompareResultSchema = Schema.Struct({
  document: Schema.String,
  left: compareViewSchema,
  right: compareViewSchema,
  diff: Schema.Struct({
    workChanges: Schema.Array(
      Schema.Struct({
        key: workKeyShape,
        presence: Schema.Literals(["both", "left", "right"]),
        added: Schema.Array(Schema.Struct({ path: workPath, right: Schema.Unknown })),
        removed: Schema.Array(Schema.Struct({ path: workPath, left: Schema.Unknown })),
        changed: Schema.Array(
          Schema.Struct({ path: workPath, left: Schema.Unknown, right: Schema.Unknown }),
        ),
      }),
    ),
    measurementChanges: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["pin", "rehearsal", "spatial"]),
        subject: Schema.String,
        left: Schema.Unknown,
        right: Schema.Unknown,
        changed: Schema.Boolean,
      }),
    ),
  }),
});

const syncImpactRequestSchema = Schema.Struct({
  before: uuid.annotate({ description: syncId("earlier") }),
  after: uuid.annotate({ description: syncId("later") }),
  document: Schema.String.annotate({
    description: "Document key whose alternatives to check: document of the later sync's row.",
  }),
  observationId: Schema.optional(Schema.String),
});
const sweepVerdictSchema = Schema.Literals([
  "full-clear",
  "full-blocked",
  "sampled-gap",
  "unknown",
]);
const sweepCheckSchema = Schema.Struct({
  kind: Schema.Literals(["pin", "edit"]),
  id: Schema.String,
  status: Schema.Literals(["answered", "gap"]),
  verdict: Schema.NullOr(sweepVerdictSchema),
  minClearanceFt: Schema.NullOr(Schema.Number),
  obstructions: Schema.Array(Schema.String),
  gap: Schema.NullOr(Schema.String),
});
const impactAlternativeSchema = Schema.Struct({
  id: uuid,
  name: Schema.String,
  revision: count,
  basePointId: Schema.String,
});
const impactFindingSchema = Schema.Struct({
  uniqueId: Schema.String,
  elementId: Schema.Number,
  change: Schema.Literals(["arrived", "departed", "moved", "changed"]),
  effect: Schema.Literals([
    "edit-subject",
    "pin-subject",
    "pin-obstruction",
    "now-blocks",
    "now-clears",
  ]),
  edit: Schema.NullOr(Schema.String),
  pin: Schema.NullOr(Schema.String),
  verdict: Schema.NullOr(sweepVerdictSchema),
  minClearanceFt: Schema.NullOr(Schema.Number),
  reason: Schema.String,
});
const syncImpactResultSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal("gap"), gaps: syncCompareResultSchema.fields.gaps }),
  Schema.Struct({
    status: Schema.Literal("compared"),
    evaluationScope: Schema.Literal("observed-post-sync-path"),
    afterBasis: spaceBasisSchema,
    arrived: syncCompareResultSchema.fields.arrived,
    departed: syncCompareResultSchema.fields.departed,
    moved: syncCompareResultSchema.fields.moved,
    changed: syncCompareResultSchema.fields.changed,
    unchanged: count,
    observation: Schema.NullOr(
      Schema.Struct({ observationIds: Schema.Array(Schema.String), observedAt: Schema.String }),
    ),
    observationGap: Schema.NullOr(Schema.String),
    affectedAlternatives: Schema.Array(
      Schema.Struct({
        alternative: impactAlternativeSchema,
        findings: Schema.NonEmptyArray(impactFindingSchema),
        checks: Schema.Array(sweepCheckSchema),
        unknowns: Schema.Array(Schema.String),
      }),
    ),
    otherAlternatives: Schema.Array(
      Schema.Struct({
        alternative: impactAlternativeSchema,
        status: Schema.Literals(["unaffected", "unknown"]),
        reason: Schema.NullOr(Schema.String),
        checks: Schema.Array(sweepCheckSchema),
        unknowns: Schema.Array(Schema.String),
      }),
    ),
  }),
]);

export {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_ORIGIN_HEADER,
  HOST_RPC_SDK_SESSION_HEADER,
} from "./contracts/session-contracts.ts";

export type HostSessionScope = {
  readonly session?:
    | { readonly id: string }
    | { readonly pid: number }
    | {
        readonly session: string;
        readonly processIncarnation: { readonly pid: number; readonly startedAt: number };
      }
    | undefined;
  readonly bridgeSessionId?: string | undefined;
  readonly documentKey?: string | undefined;
  readonly documentFence?:
    | {
        readonly incarnationId: string;
        readonly openId: string;
        readonly keyEpoch: number;
      }
    | undefined;
};

export const HostLogTarget = {
  Host: "Host",
  Revit: "Revit",
  All: "All",
} as const;

export type HostLogTarget = (typeof HostLogTarget)[keyof typeof HostLogTarget];

const hostLogTargetSchema = Schema.Literals(["Host", "Revit", "All"]);

const hostLogFileDataSchema = Schema.Struct({
  label: Schema.String,
  filePath: Schema.String,
  lines: Schema.Array(Schema.String),
});

const hostLogsDataSchema = Schema.Struct({
  files: Schema.Array(hostLogFileDataSchema),
});

const hostLogsRequestSchema = Schema.Struct({
  target: hostLogTargetSchema,
  tailLineCount: Schema.Number,
});

const hostShellOpenRequestSchema = Schema.Struct({
  path: Schema.String,
});

const hostShellOpenDataSchema = Schema.Struct({
  opened: Schema.Boolean,
  path: Schema.String,
});

const pointerFields = {
  route: Schema.String,
  target: Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]),
  label: Schema.String,
};
const pointerSchema = Schema.Struct({
  id: Schema.String,
  ...pointerFields,
  at: Schema.String,
});
const pointersThreadRequestSchema = Schema.Struct({
  thread: Schema.optional(Schema.String),
});
const pointersPointRequestSchema = Schema.Struct({
  ...pointersThreadRequestSchema.fields,
  ...pointerFields,
});
const pointersDismissRequestSchema = Schema.Struct({
  ...pointersThreadRequestSchema.fields,
  id: Schema.String,
});
const pointersDataSchema = Schema.Struct({
  threadId: Schema.String,
  pointers: Schema.Array(pointerSchema),
});

const podMemberSchema = Schema.Struct({ pod: Schema.String, path: Schema.String });
export type PodMember = Schema.Schema.Type<typeof podMemberSchema>;

const memberIssueSchema = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  path: Schema.String,
  severity: Schema.Literals(["error", "warning", "info"]),
  suggestion: Schema.optional(Schema.NullOr(Schema.String)),
});

const podEntrypointSchema = Schema.Struct({
  sourcePath: Schema.String,
  icon: Schema.optional(Schema.String),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});

const podContributionSchema = Schema.Struct({
  kind: Schema.Literals(["script", "page", "skill", "member", "route"]),
  path: Schema.String,
  memberPath: Schema.String,
  key: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  icon: Schema.optional(Schema.String),
});

const contentHomeSchema = Schema.Struct({
  tier: Schema.Literals(["user", "project", "firm"]),
  path: Schema.String,
});

export const podListResponseSchema = Schema.Struct({
  pods: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      version: Schema.String,
      folder: Schema.String,
      home: Schema.optional(contentHomeSchema),
      entrypoints: Schema.Array(podEntrypointSchema),
      contributions: Schema.Array(podContributionSchema),
      members: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          sha256: Schema.String,
          schema: Schema.NullOr(Schema.String),
        }),
      ),
      diagnostics: Schema.Array(memberIssueSchema),
    }),
  ),
  projectPods: Schema.optional(Schema.String),
  unreadable: Schema.Array(Schema.Struct({ folder: Schema.String, message: Schema.String })),
});
export type PodList = Schema.Schema.Type<typeof podListResponseSchema>;
const podListRequestSchema = Schema.Union([
  Schema.Struct({ projection: Schema.optional(Schema.Literals(["full"])) }),
  Schema.Struct({ projection: Schema.Literals(["identity"]), folder: Schema.String }),
]);
const podListIdentityResponseSchema = Schema.Struct({
  projection: Schema.Literals(["identity"]),
  identity: Schema.Struct({ id: Schema.String, folder: Schema.String }),
});

const podBundleSchema = Schema.Struct({
  files: Schema.Array(Schema.Struct({ path: Schema.String, bytesBase64: Schema.String })),
});

const podCaptureRequestSchema = Schema.Struct({ pod: Schema.String });
const podCaptureResponseSchema = Schema.Struct({
  id: Schema.String,
  folder: Schema.String,
  directory: Schema.String,
  entrypoints: Schema.Array(podEntrypointSchema),
  contributions: Schema.Array(podContributionSchema),
  sourceBundle: podBundleSchema,
  memberBundle: podBundleSchema,
});

const podPromoteRequestSchema = Schema.Struct({
  page: Schema.String,
  id: Schema.String,
  name: Schema.optional(Schema.String),
});
const podPromoteResponseSchema = Schema.Struct({
  id: Schema.String,
  folder: Schema.String,
  directory: Schema.String,
  key: Schema.String,
});

const podRunsRequestSchema = Schema.Struct({
  pod: Schema.String,
  path: Schema.optional(Schema.NullOr(Schema.String)),
});

const podMemberOriginSchema = Schema.Literals(["SavedMember", "SuppliedDraft"]);
const podRunOutcomeSchema = Schema.Literals(["Succeeded", "Failed", "Cancelled"]);

const podReceiptFields = {
  podId: Schema.NullOr(Schema.String),
  operation: Schema.String,
  planHash: Schema.NullOr(Schema.String),
  outcome: podRunOutcomeSchema,
  outputs: Schema.Array(Schema.String),
  reason: Schema.NullOr(Schema.String),
};
const podReceiptSchema = Schema.Union([
  Schema.Struct({
    ...podReceiptFields,
    origin: Schema.Literal("Operation"),
    memberPath: Schema.Null,
    memberSha256: Schema.Null,
  }),
  Schema.Struct({
    ...podReceiptFields,
    origin: Schema.NullOr(podMemberOriginSchema),
    memberPath: Schema.NullOr(Schema.String),
    memberSha256: Schema.NullOr(Schema.String),
  }),
]);

const podRunSourceSchema = Schema.Struct({
  kind: Schema.String,
  origin: Schema.optional(Schema.String),
  pod: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.optional(Schema.NullOr(Schema.String)),
  sha256: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
});

export const podRunsResponseSchema = Schema.Struct({
  runs: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      receiptPath: Schema.String,
      receipt: Schema.NullOr(podReceiptSchema),
      source: Schema.optional(podRunSourceSchema),
      error: Schema.NullOr(Schema.String),
    }),
  ),
});
export type PodRuns = Schema.Schema.Type<typeof podRunsResponseSchema>;

const podMemberReadResponseSchema = Schema.Struct({
  content: Schema.String,
  sha256: Schema.String,
  bytesBase64: Schema.String,
  home: Schema.optional(contentHomeSchema),
  modifiedAt: Schema.optional(Schema.String),
});

const podMemberWriteRequestSchema = Schema.Struct({
  ...podMemberSchema.fields,
  content: Schema.String,
});
export type PodMemberWriteRequest = Schema.Schema.Type<typeof podMemberWriteRequestSchema>;

const podMemberSaveRequestSchema = Schema.Struct({
  ...podMemberWriteRequestSchema.fields,
  expectedSha256: Schema.String,
});
export type PodMemberSaveRequest = Schema.Schema.Type<typeof podMemberSaveRequestSchema>;

const podMemberWrittenSchema = Schema.Struct({
  ...podMemberSchema.fields,
  sha256: Schema.String,
});
export type PodMemberWritten = Schema.Schema.Type<typeof podMemberWrittenSchema>;

const podMemberComposeRequestSchema = Schema.Struct({
  pod: Schema.optional(Schema.String),
  path: Schema.String,
  content: Schema.optional(Schema.NullOr(Schema.String)),
  schemaJson: Schema.optional(Schema.String),
});

const composedMemberFields = {
  path: Schema.String,
  sha256: Schema.String,
  bytesBase64: Schema.String,
};
export const podMemberComposeResponseSchema = Schema.Struct({
  sha256: Schema.String,
  schemaUrl: Schema.NullOr(Schema.String),
  schemaJson: Schema.NullOr(Schema.String),
  composed: Schema.NullOr(Schema.String),
  source: Schema.Struct({
    id: Schema.NullOr(Schema.String),
    ...composedMemberFields,
    origin: podMemberOriginSchema,
  }),
  diagnostics: Schema.Array(memberIssueSchema),
  dependencies: Schema.Array(Schema.Struct({ id: Schema.String, ...composedMemberFields })),
  schemaValidation: Schema.Literals(["passed", "failed", "not-run", "no-schema", "unavailable"]),
  semanticValidation: Schema.Literals(["passed", "failed", "not-run", "unavailable"]),
});
export type PodMemberComposeResponse = Schema.Schema.Type<typeof podMemberComposeResponseSchema>;

export const bridgeSessionsListSchema = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({
      activeDocumentCloudModelGuid: Schema.optional(Schema.NullOr(Schema.String)),
      activeDocumentPath: Schema.optional(Schema.NullOr(Schema.String)),
      activeDocumentTitle: Schema.optional(Schema.NullOr(Schema.String)),
      activeDocumentIsFamilyDocument: Schema.optional(Schema.NullOr(Schema.Boolean)),
      activeDocumentObservedAtUnixMs: Schema.optional(Schema.NullOr(Schema.Number)),
      buildStamp: Schema.optional(Schema.NullOr(Schema.String)),
      connected: Schema.Boolean,
      custody: Schema.optional(Schema.NullOr(Schema.String)),
      lane: Schema.optional(Schema.NullOr(Schema.String)),
      openDocumentCount: Schema.Number,
      openDocuments: Schema.NullOr(Schema.Array(bridgeDocumentSnapshotSchema)),
      lineage: Schema.optional(Schema.NullOr(Schema.Array(bridgeDocumentLineageEventSchema))),
      processId: Schema.optional(Schema.NullOr(Schema.Number)),
      processStartUtcUnixMs: Schema.optional(Schema.NullOr(Schema.Number)),
      revitVersion: Schema.optional(Schema.NullOr(Schema.String)),
      runtimeFramework: Schema.optional(Schema.NullOr(Schema.String)),
      sdkSessionId: Schema.optional(Schema.NullOr(Schema.String)),
      sessionId: Schema.String,
    }),
  ),
});

export type BridgeSessionsListData = Schema.Schema.Type<typeof bridgeSessionsListSchema>;
export type BridgeSessionListEntry = BridgeSessionsListData["sessions"][number];

export const hostProbeDataSchema = Schema.Struct({
  runtimeMatch: Schema.optional(
    Schema.Literals(["verified", "disconnected", "unknown", "refused"]),
  ),
  runtimeRefusal: Schema.optional(Schema.NullOr(Schema.String)),
  bridgeIsConnected: Schema.Boolean,
  capabilities: Schema.Struct({ revit: Schema.Boolean }),
  controllerId: Schema.String,
  disconnectReason: Schema.optional(Schema.NullOr(Schema.String)),
  executablePath: Schema.optional(Schema.String),
  hostContractVersion: Schema.Number,
  lane: Schema.optional(Schema.Literals(["dev", "installed"])),
  processId: Schema.optional(Schema.Number),
  runtimeIdentity: Schema.String,
  serviceName: Schema.String,
  version: Schema.String,
  sourceRoot: Schema.optional(Schema.NullOr(Schema.String)),
  installedRoot: Schema.optional(Schema.NullOr(Schema.String)),
  world: Schema.Struct({
    id: Schema.String,
    root: Schema.String,
    storage: Schema.Struct({ kind: Schema.Literals(["local-unversioned"]) }),
    isolation: Schema.Literals(["none"]),
  }),
  homes: Schema.optional(
    Schema.Array(
      Schema.Struct({
        ...contentHomeSchema.fields,
        found: Schema.Literals(["documents", "override", "config", "pointer", "default"]),
      }),
    ),
  ),
  firmHomeNotice: Schema.optional(Schema.NullOr(Schema.String)),
});

const hostTopologyDataSchema = Schema.Struct({
  observedAtUtc: Schema.String,
  host: hostProbeDataSchema,
  sessions: bridgeSessionsListSchema.fields.sessions,
});

const hostResourceFileStateDataSchema = Schema.Struct({
  exists: Schema.Boolean,
  label: Schema.String,
  lastWriteTimeUnixMs: Schema.optional(Schema.NullOr(Schema.Number)),
  note: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.optional(Schema.NullOr(Schema.String)),
  provenance: Schema.String,
  sizeBytes: Schema.optional(Schema.NullOr(Schema.Number)),
});

const hostParameterResourceDataSchema = Schema.Struct({
  globalStateDirectoryPath: Schema.String,
  parameterServiceCacheFiles: Schema.Array(hostResourceFileStateDataSchema),
  sharedParametersFile: hostResourceFileStateDataSchema,
});

const hostWorkbenchResourcesDataSchema = Schema.Struct({
  parameters: hostParameterResourceDataSchema,
});

const hostActiveDocumentSummarySchema = Schema.Struct({
  cloudModelGuid: Schema.optional(Schema.NullOr(Schema.String)),
  cloudModelUrn: Schema.optional(Schema.NullOr(Schema.String)),
  cloudProjectGuid: Schema.optional(Schema.NullOr(Schema.String)),
  isFamilyDocument: Schema.Boolean,
  isModelInCloud: Schema.Boolean,
  isWorkshared: Schema.Boolean,
  key: Schema.optional(Schema.NullOr(Schema.String)),
  observedAtUnixMs: Schema.Number,
  path: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
});

const hostSessionSummaryDataSchema = Schema.Struct({
  activeDocument: Schema.optional(Schema.NullOr(hostActiveDocumentSummarySchema)),
  bridgeIsConnected: Schema.Boolean,
  buildStamp: Schema.optional(Schema.NullOr(Schema.String)),
  custody: Schema.optional(Schema.NullOr(Schema.String)),
  lane: Schema.optional(Schema.NullOr(Schema.String)),
  openDocumentCount: Schema.Number,
  processId: Schema.optional(Schema.NullOr(Schema.Number)),
  revitVersion: Schema.optional(Schema.NullOr(Schema.String)),
  runtimeAssemblies: Schema.Array(hostRuntimeAssemblyDataSchema),
  runtimeFramework: Schema.optional(Schema.NullOr(Schema.String)),
  sdkSessionId: Schema.optional(Schema.NullOr(Schema.String)),
  sessionId: Schema.optional(Schema.NullOr(Schema.String)),
  workbenchResources: hostWorkbenchResourcesDataSchema,
});

const settingTier = Schema.Literals(["user", "project", "firm"]);
const settingsTiersReadRequestSchema = Schema.Struct({ owner: Schema.String });
const settingsTiersDataSchema = Schema.Struct({
  tiers: Schema.Array(
    Schema.Struct({
      tier: settingTier,
      home: Schema.NullOr(Schema.String),
      name: Schema.NullOr(Schema.String),
      notFound: Schema.optional(Schema.String),
      path: Schema.NullOr(Schema.String),
      sha256: Schema.NullOr(Schema.String),
      json: Schema.optional(Schema.Unknown),
      error: Schema.optional(Schema.String),
    }),
  ),
});
const ribbonReadRequestSchema = Schema.Struct({
  picker: Schema.optional(Schema.Struct({ tier: settingTier, keys: Schema.Array(Schema.String) })),
});
const ribbonReadDataSchema = Schema.Struct({
  projectHome: Schema.Literals(["no-project", "needs-folder", "rebind", "moved-or-copy", "ready"]),
  projectFolder: Schema.NullOr(Schema.String),
  projectSettingsHomeId: Schema.NullOr(Schema.String),
  tiers: Schema.Array(
    Schema.Struct({
      tier: settingTier,
      key: Schema.NullOr(Schema.String),
      href: Schema.NullOr(Schema.String),
      refusal: Schema.NullOr(Schema.String),
      sha256: Schema.NullOr(Schema.String),
    }),
  ),
  eligible: Schema.optional(Schema.Array(Schema.String)),
});
const settingWriteBinding = Schema.Struct({
  path: Schema.NonEmptyArray(Schema.String),
  value: Schema.Unknown,
});
const settingWriteHome = Schema.Struct({
  owner: Schema.String,
  tier: settingTier,
  expectedSha256: Schema.NullOr(Schema.String),
  expectedHomeId: Schema.optional(Schema.String),
});
const settingsTiersWriteRequestSchema = Schema.Union([
  Schema.Struct({ ...settingWriteHome.fields, ...settingWriteBinding.fields }),
  Schema.Struct({ ...settingWriteHome.fields, changes: Schema.NonEmptyArray(settingWriteBinding) }),
]);
const settingsTiersWrittenSchema = Schema.Struct({
  tier: settingTier,
  path: Schema.String,
  sha256: Schema.String,
  priorSha256: Schema.NullOr(Schema.String),
  by: Schema.String,
  at: Schema.String,
});

export type HostLocalCatalogEntry<K extends string = TsOnlyOperationKey> = Omit<
  HostOperationDefinition,
  "intent"
> & {
  readonly key: K;
  readonly origin: "host-local";
};

type BuiltinOperation = Omit<
  HostLocalCatalogEntry<string>,
  | "key"
  | "origin"
  | "subject"
  | "touches"
  | "cardinality"
  | "needs"
  | "effect"
  | "costTier"
  | "visibility"
  | "requestTypeName"
> &
  Partial<
    Pick<
      HostLocalCatalogEntry<string>,
      "subject" | "touches" | "needs" | "effect" | "costTier" | "visibility"
    >
  > & {
    response: Schema.Top;
  } & (
    | { request?: never; requestTypeName?: never }
    | { request: Schema.Top; requestTypeName: string }
  );

const { key: _nativeKey, ...rehearsal } = hostOpCatalog.find(
  (op) => op.key === "rehearsal.native-run",
)!;
const rehearsalSchema = JSON.parse(rehearsal.responseSchemaJson);
rehearsalSchema.properties.region = { type: "null" };

const zodSide = <A>(schema: z.ZodType) =>
  Schema.Unknown.check(
    Schema.makeFilter((u) => {
      const parsed = schema.safeParse(u);
      return parsed.success || z.prettifyError(parsed.error);
    }),
  ) as unknown as Schema.Codec<A>;
const zodOperation = <I extends z.ZodType, O extends z.ZodType>(request: I, response: O) => ({
  request: zodSide<z.input<I>>(request),
  response: zodSide<z.output<O>>(response),
  requestSchemaJson: JSON.stringify(z.toJSONSchema(request, { io: "input" })),
  responseSchemaJson: JSON.stringify(z.toJSONSchema(response)),
});

export const builtinLocalSchemas = {
  "placement.build.apply": {
    request: Schema.declare(
      (u: unknown): u is z.infer<typeof placementBuildInputSchema> =>
        placementBuildInputSchema.safeParse(u).success,
    ),
    response: Schema.declare(
      (u: unknown): u is BuildReceipt => buildReceiptSchema.safeParse(u).success,
    ),
    requestSchemaJson: JSON.stringify(z.toJSONSchema(placementBuildInputSchema)),
    responseSchemaJson: JSON.stringify(z.toJSONSchema(buildReceiptSchema)),
    requestTypeName: "PlacementBuildInput",
    responseTypeName: "BuildReceipt",
    subject: "Document",
    touches: "Geometry",
    needs: "project-document",
    effect: "ModelWrite",
    costTier: "Mutation",
    displayName: "Build placement",
    description:
      "Solve a duct draft with intentJson, convert it on the live level, or Keep a manual conversion. Manual conversion stays replaceable until Keep. Automatic conversion keeps on success. Pin expectedGeneration and expectedTerminalIds to recheck the draft. Optionally name an alternative revision and confirmed rehearsalRunId to compare the real build. Returns a separate build receipt. Synchronization is a separate action.",
    searchTerms: ["placement", "duct", "convert", "keep", "draft", "build"],
  },
  "pointers.point": {
    request: pointersPointRequestSchema,
    response: pointersDataSchema,
    effect: "SessionWrite",
    displayName: "Point At",
    description:
      "Highlight a subject or route place for the person in this thread, without changing their selection, URL or camera. target is a SubjectRef code, or the route's attention field text (route:<r>.view fields). It remains until pointers.dismiss; a durable note is a separate findings.say.",
    requestTypeName: "PointersPointRequest",
    responseTypeName: "PointersData",
    searchTerms: ["point", "point at", "highlight", "show me", "this one", "pointer", "attention"],
  },
  "pointers.list": {
    request: pointersThreadRequestSchema,
    response: pointersDataSchema,
    displayName: "Pointers",
    description: "List what this thread is pointing at, newest last.",
    requestTypeName: "PointersThreadRequest",
    responseTypeName: "PointersData",
    searchTerms: ["pointers", "pointing", "highlighted"],
  },
  "pointers.dismiss": {
    request: pointersDismissRequestSchema,
    response: pointersDataSchema,
    effect: "SessionWrite",
    displayName: "Dismiss Pointer",
    description: "Remove one pointer from this thread's list by id.",
    requestTypeName: "PointersDismissRequest",
    responseTypeName: "PointersData",
    searchTerms: ["dismiss", "pointer", "unpoint"],
  },
  "host.shell.open": {
    request: hostShellOpenRequestSchema,
    response: hostShellOpenDataSchema,
    effect: "SessionWrite",
    displayName: "Open Path",
    description:
      "Open an existing absolute file or directory path with the operating system default handler. No Revit session is needed.",
    visibility: "EscalationVisible",
    costTier: "Mutation",
    requestTypeName: "HostShellOpenRequest",
    responseTypeName: "HostShellOpenData",
    searchTerms: ["host", "shell", "open", "file", "directory", "default app", "artifact"],
  },
  "pod.list": {
    request: podListRequestSchema,
    requestTypeName: "NoRequest",
    response: Schema.Union([podListResponseSchema, podListIdentityResponseSchema]),
    displayName: "Pods",
    description:
      "Every installed pod under Pods in the content home: manifest id, name, version, folder, entrypoints, and members with sha256 and $schema. Members only — runs under output/ answer to pod.runs. Diagnostics cover the manifest only; a bad member never hides its siblings.",
    responseTypeName: "PodList",
    searchTerms: ["pods", "members", "settings", "specs", "list", "browse"],
  },
  "pod.capture": {
    request: podCaptureRequestSchema,
    response: podCaptureResponseSchema,
    displayName: "Capture Pod",
    description:
      "One installed pod's frozen execution input by manifest id: admitted member bytes (memberBundle), entrypoints and canonical contribution keys, read once from its admitted package. A pod with error diagnostics refuses. No Revit session is needed.",
    visibility: "ExpertOnly",
    requestTypeName: "PodCaptureRequest",
    responseTypeName: "PodCapture",
    searchTerms: ["pod", "capture", "source", "bundle", "entrypoints", "palette"],
  },
  "pod.promote": {
    request: podPromoteRequestSchema,
    response: podPromoteResponseSchema,
    effect: "SessionWrite",
    displayName: "Promote Page to Pod",
    description:
      "Move a scratch Page (Pages/<page>/ in the content home) into a new pod <id> as pages/<page>/, byte for byte, so it can be given scripts and shared. The HTML is never rewritten; the scratch Page is removed once the pod holds it; the pod.json it writes declares no cells, so the Page remembers nothing until you add them. Returns the promoted Page's key.",
    costTier: "Mutation",
    requestTypeName: "PodPromoteRequest",
    responseTypeName: "PodPromote",
    searchTerms: ["pod", "promote", "page", "share", "publish", "wrap"],
  },
  "pod.runs": {
    request: podRunsRequestSchema,
    response: podRunsResponseSchema,
    displayName: "Pod Runs",
    description:
      "One pod's run receipts in this machine's state (Runs/<pod id>/<runId>/), newest first, optionally narrowed to one member path. A run folder with no readable receipt still lists, with the reason.",
    requestTypeName: "PodRunsRequest",
    responseTypeName: "PodRuns",
    searchTerms: ["pod", "runs", "receipts", "output", "apply", "history"],
  },
  "pod.member.read": {
    request: podMemberSchema,
    response: podMemberReadResponseSchema,
    displayName: "Read Pod Member",
    description: "Read one pod member's exact text and sha256, addressed as { pod, path }.",
    requestTypeName: "PodMember",
    responseTypeName: "PodMemberRead",
    searchTerms: ["pod", "member", "read", "open", "spec", "settings"],
  },
  "pod.member.write": {
    request: podMemberWriteRequestSchema,
    response: podMemberWrittenSchema,
    effect: "SessionWrite",
    displayName: "Write Pod Member",
    description:
      "Create a new pod member; refuses an existing path. Returns the written sha256. Capture and save-as-new use this.",
    visibility: "EscalationVisible",
    costTier: "Mutation",
    requestTypeName: "PodMemberWriteRequest",
    responseTypeName: "PodMemberWritten",
    searchTerms: ["pod", "member", "write", "create", "capture", "spec"],
  },
  "pod.member.save": {
    request: podMemberSaveRequestSchema,
    response: podMemberWrittenSchema,
    effect: "SessionWrite",
    displayName: "Save Pod Member",
    description:
      "Overwrite an existing pod member only when expectedSha256 names its current bytes. Returns the new sha256.",
    visibility: "EscalationVisible",
    costTier: "Mutation",
    requestTypeName: "PodMemberSaveRequest",
    responseTypeName: "PodMemberWritten",
    searchTerms: ["pod", "member", "save", "overwrite", "edit", "spec"],
  },
  "pod.member.compose": {
    request: podMemberComposeRequestSchema,
    response: podMemberComposeResponseSchema,
    effect: "SessionWrite",
    displayName: "Compose Pod Member",
    description:
      "Validate a member or unsaved draft: JSON schema structure in the host (offline), composition and semantic checks through the Revit session when one is attached. Without a session, $include/$preset members report that composition needs Revit.",
    costTier: "Bounded",
    requestTypeName: "PodMemberComposeRequest",
    responseTypeName: "PodMemberComposeResponse",
    searchTerms: ["pod", "member", "compose", "validate", "schema", "include", "preset"],
  },
  "toolbar.ribbon.read": {
    request: ribbonReadRequestSchema,
    response: ribbonReadDataSchema,
    displayName: "Read Toolbar Ribbon",
    description: "Resolve the configured toolbar Page in each tier for the requested document.",
    costTier: "Bounded",
    requestTypeName: "RibbonReadRequest",
    responseTypeName: "RibbonReadData",
    searchTerms: ["toolbar", "ribbon", "firm", "project", "mine", "page"],
  },
  "settings.tiers.read": {
    request: settingsTiersReadRequestSchema,
    response: settingsTiersDataSchema,
    displayName: "Read Setting Tiers",
    description:
      "Read Settings/<owner>.json from the user home, the target model's project home and the firm home. Each tier names its home, or says why none was found; the most specific tier that states a value serves it.",
    requestTypeName: "SettingsTiersReadRequest",
    responseTypeName: "SettingsTiersData",
    searchTerms: ["settings", "tier", "firm", "project", "user", "criteria", "provenance"],
  },
  "settings.tiers.write": {
    request: settingsTiersWriteRequestSchema,
    response: settingsTiersWrittenSchema,
    effect: "SessionWrite",
    displayName: "Save Setting At Tier",
    description:
      "Save a value at { owner, tier, path } or apply a changes list together in one Settings/<owner>.json file. The expectedSha256 must name the file's current bytes (null: no file yet). A null value removes it from the tier. One home-write receipt records the file, the writer and the prior bytes.",
    visibility: "EscalationVisible",
    costTier: "Mutation",
    requestTypeName: "SettingsTiersWriteRequest",
    responseTypeName: "SettingsTiersWritten",
    searchTerms: ["settings", "tier", "save", "firm", "project", "override", "criteria"],
  },
  "host.topology": {
    response: hostTopologyDataSchema,
    displayName: "Session Topology",
    description:
      "The operator's map in one snapshot: host identity/health plus every connected Revit session (custody, lane, pe-revit session id, pid, open documents). Replaces the host.status + bridge.sessions.list join; observedAtUtc stamps freshness (host clock).",
    responseTypeName: "HostTopologyData",
    searchTerms: ["topology", "sessions", "glance", "operator", "map", "connected", "lanes"],
  },
  "host.status": {
    response: hostProbeDataSchema,
    displayName: "Host Status",
    description:
      "Host process health: contract versions, bridge connectivity, lane, and agent-runtime availability.",
    visibility: "ExpertOnly",
    responseTypeName: "HostProbeData",
    searchTerms: ["host", "status", "health", "diagnostics", "contract", "runtime", "lane"],
  },
  "bridge.sessions.summary": {
    response: hostSessionSummaryDataSchema,
    displayName: "Bridge Session Summary",
    description:
      "Active Revit session summary: open document, available modules, and runtime assemblies.",
    visibility: "EscalationVisible",
    responseTypeName: "HostSessionSummaryData",
    searchTerms: ["bridge", "session", "summary", "active document", "modules"],
  },
  "bridge.sessions.list": {
    response: bridgeSessionsListSchema,
    displayName: "Bridge Sessions",
    description: "All connected Revit bridge sessions (process id, version, open documents).",
    visibility: "ExpertOnly",
    responseTypeName: "BridgeSessionsListData",
    searchTerms: ["bridge", "sessions", "list", "connected", "revit"],
  },
  "space.query": {
    request: spaceQueryRequestSchema,
    response: spaceQueryResultSchema,
    displayName: "Ask a Dated Space Question",
    description:
      "Answer any Space question (route, clearance, containment, corridor, census, slice, probe, sweep, scene) through the one spatial engine over retained evidence, with Revit open or closed. Select an unbuilt design with alternative { id, revision } alone or with its documentKey. This computes a proposed answer from the base point and that revision’s space-proposals Work, never acquiring or saving it. Add alternative.rehearsal (a run id from rehearsal.run) to read instead the region Revit captured inside that confirmed rehearsal of the same alternative revision, labelled origin rehearsed with the run; created element IDs describe only that run and are not current model evidence, a scene of a rehearsal is refused (rehearsal.scene-unavailable: ask for sections), another alternative or revision, or a run that is not confirmed, is refused by name, and a question outside the captured region is an outside-reach gap. Omit basis and History headers. To exclude proposed geometry such as a pipe from its own clearance sweep, supply edit IDs in question.proposalExclusions (except for route and scene). Only explicit intent analysis can name a later observation of the same model state. For observed reality select by observationId (one exact capture), observationIds (the exact set from picture provenance, without an alternative), or basis (exact opening and revision), inside the input. A documentKey alone asks live. Multiple copies require an exact session or opening, otherwise the result is an ambiguous-opening gap. A selected opening that no longer matches returns stale-opening. With one matching opening the host binds its exact opening and revision, consults every unsuperseded capture of the newest model state at that basis together (or asks the engine with zero evidence when none exists yet), and on an outside-reach gap acquires the requested bounds or placed focus through bounded revit.detail.space-scene slices (Expensive). Conflicting chunk digests prompt one fresh live read superseding the conflicting captures; with it closed, or from a Page, a document alone selects nothing. Under a History point a question the document asked before that point returns its saved answer unchanged (selection intent saved); any other question is a new answer over the point's own evidence, labelled analysis with the observations and rules it used; intent saved returns only that recorded answer or refuses; only intent analysis may name a later observation, and only one of the point's own model state (the same sources at the same revisions), and nothing is acquired while a point is held. Returns kind, the observation's date, basis, rules, sources and selection with liveSession null, and either the answer or a named gap (missing-observation, point-without-basis, other-document, other-basis, outside-point, incompatible-evidence, superseded-observation, missing-chunk, corrupt-chunk, outside-reach, omitted, unloaded-source, incompatible-revision, proposal-unresolved, unsupported-question). A scene answer is a host-published projection: fetch its artifact by digest.",

    costTier: "Expensive",
    requestTypeName: "SpaceQueryRequest",
    responseTypeName: "SpaceQueryResult",
    searchTerms: [
      "space",
      "route",
      "clearance",
      "census",
      "slice",
      "probe",
      "sweep",
      "scene",
      "offline",
      "observation",
      "dated",
      "alternative",
      "replay",
    ],
  },
  "document.sync.compare": {
    request: syncCompareRequestSchema,
    response: syncCompareResultSchema,
    displayName: "Compare Two Syncs",
    description:
      "Compare the physical inventories two synchronize attempts retained, by sync id, with Revit open or closed. Returns elements that arrived, departed, moved or changed version by unique ID; a moved one carries the box it left (from) and the box it is in (to), in feet. To show what moved as a picture, draw both boxes as SVG in a Page (pe_do kind page), then capture_page it. Equal content means equal observed inventory, never the same version or a parent. A sync that retained no capture, or whose bytes are missing, is a dated gap; two captures of different scopes refuse. Never asks Revit.",
    costTier: "Bounded",
    requestTypeName: "SyncCompareRequest",
    responseTypeName: "SyncCompareResult",
    searchTerms: [
      "sync",
      "synchronize",
      "compare",
      "history",
      "changes",
      "moved",
      "element-digest",
    ],
  },
  "document.sync.impact": {
    request: syncImpactRequestSchema,
    response: syncImpactResultSchema,
    displayName: "Which Designs a Sync Reaches",
    description:
      "Given two sync ids (possibly from two locals of one central) and the document whose alternatives to check, compare the two retained captures by element uniqueId and report which alternatives the arrived, departed, moved or changed elements reach, and why: a proposal that edits the element, a kept crossing pin whose subject or recorded obstruction it is, or a clearance sweep of the pin's path or a proposed run, replayed offline through Pe.Space over the observed Space capture at the later sync's own whole basis (or an observationId of exactly that basis; a capture of another revision or document is observationGap, a rehearsal refuses), that the element now blocks or, only on a conclusive full-clear, no longer blocks. evaluationScope observed-post-sync-path: each pin path and proposed round run is swept alone; moves, removals, replacements, boxes and rectangular runs are not applied and are listed in unknowns. Each finding names the uniqueId, elementId, change, alternative, edit or pin and the verdict and clearance. The document must be the later sync's or a local of the same central (selection.document-mismatch, 409). A sync with no retained capture is a dated gap; unreadable proposals or pins, incomplete sweeps (sampled-gap, unknown, a capped witness list) and caller-measured pins are unknowns, and no alternative is called unaffected while any remains. Never asks Revit.",
    costTier: "Bounded",
    requestTypeName: "SyncImpactRequest",
    responseTypeName: "SyncImpactResult",
    searchTerms: ["sync", "impact", "obstacle", "alternative", "proposal", "blocked", "route"],
  },
  "decision.compare": {
    request: decisionCompareRequestSchema,
    response: decisionCompareResultSchema,
    displayName: "Compare Two Design Sides",
    description:
      "Compare two sides of one document by actual values: each side is exactly one selection, a History point { kind: point, pointId }, an alternative { kind: alternative, alternativeId, revision? (latest when omitted) } or today { kind: live, document? }. Each side returns its actual Work documents (key, revision, sha256, doc), its kept crossing pins with the host-derived verdict, clearance and obstructions plus any unreadable evidence (a point holds only pins committed before its seal), an alternative's kept schedule readings (verified, missing or corrupt) and rehearsals (state, reason, systems, restoration), and, when question (a space.query question) is given, that question answered offline on the side: a point over its own sealed evidence, an alternative over its base point plus its space-proposals (origin proposed; Revit's rehearsal is rehearsalStanding), live over the uniquely matching open copy or a dated last capture when closed. Multiple copies without a unique target give an ambiguous-opening gap (never acquiring; its basisId names exactly the captures that answered). diff.workChanges lists added, removed and changed paths per Work with both values; diff.measurementChanges compares pin verdicts, rehearsal standing and the spatial answer of any kind (status, gap and the whole answer without timings). A side never reads another side's state; a point, alternative or live side of another document refuses selection.document-mismatch (409) before anything is read. Never acquires geometry or changes the model: a live side makes one lightweight space-status read of the open copy's sources (its links, placements and revisions) to decide which captures stand for it now, and gaps when Revit cannot report them.",
    costTier: "Bounded",
    requestTypeName: "DecisionCompareRequest",
    responseTypeName: "DecisionCompareResult",
    searchTerms: ["compare", "decision", "alternative", "history", "point", "live", "options"],
  },
  "alternatives.list": {
    ...zodOperation(alternativeListRequestSchema, alternativeListSchema),
    displayName: "List Design Alternatives",
    description:
      "List the design options kept for a document, with Revit open or closed: name, alternativeId, latest revision, the History point each started from, its parent option and what was adopted. An empty list means none was made yet: op:alternatives.fork starts one.",
    requestTypeName: "AlternativeListRequest",
    responseTypeName: "AlternativeListResult",
  },
  "alternatives.get": {
    ...zodOperation(alternativeGetRequestSchema, alternativeViewSchema),
    displayName: "Read a Design Alternative",
    description:
      "Read one design option with everything it holds: docs are its tool Work documents, and the space-proposals document is its proposed geometry. gaps names what can no longer be read.",
    requestTypeName: "AlternativeGetRequest",
    responseTypeName: "AlternativeView",
  },
  "alternatives.fork": {
    ...zodOperation(alternativeForkRequestSchema, alternativeViewSchema),
    displayName: "Start a Design Alternative",
    description:
      "Start a named design option from today, from a saved History point or from another option, without changing the model or the live design. Then put a proposal in it with op:alternatives.edit, ask op:space.query about it with alternative { id: alternativeId, revision }, compare it with op:decision.compare, try it in Revit with op:rehearsal.run, and keep it with op:alternatives.adopt.",
    effect: "SessionWrite",
    requestTypeName: "AlternativeForkRequest",
    responseTypeName: "AlternativeView",
  },
  "alternatives.edit": {
    ...zodOperation(alternativeEditRequestSchema, alternativeViewSchema),
    displayName: "Edit a Design Alternative",
    description:
      "Save a new revision of a design option: geometry it proposes to add, move, remove or replace, or changed tool Work. Nothing changes in Revit or in the live design. Returns the option at its new revision.",
    effect: "SessionWrite",
    requestTypeName: "AlternativeEditRequest",
    responseTypeName: "AlternativeView",
  },
  "alternatives.adopt": {
    ...zodOperation(alternativeAdoptRequestSchema, alternativeAdoptResultSchema),
    displayName: "Adopt a Design Alternative",
    description:
      "Make a design option's tool Work the live design. The Revit model does not change: skipped lists proposed geometry, which is built separately. kind conflicts means nothing was written because the live design changed the same values: send again with a resolution for each.",
    effect: "SessionWrite",
    requestTypeName: "AlternativeAdoptRequest",
    responseTypeName: "AlternativeAdoptResult",
  },
  "rehearsal.run": {
    ...rehearsal,
    internal: false,
    request: Schema.declare(
      (u: unknown): u is HostOps["rehearsal.native-run"]["request"] =>
        nativeRequestSchema("rehearsal.native-run").safeParse(u).success,
    ),
    response: Schema.declare(
      (u: unknown): u is HostOps["rehearsal.native-run"]["response"] & { region: null } =>
        typeof u === "object" &&
        u !== null &&
        "region" in u &&
        u.region === null &&
        nativeResponseSchema("rehearsal.native-run").safeParse(u).success,
    ),
    effect: hostOpSafety["rehearsal.native-run"].effect,
    needs: "project-document",
    requestTypeName: "RehearsalRunRequest",
    responseTypeName: "RehearsalOutcome",
    responseSchemaJson: JSON.stringify(rehearsalSchema),
  },
  "logs.tail": {
    request: hostLogsRequestSchema,
    response: hostLogsDataSchema,
    displayName: "Tail Logs",
    description: "Tail the host and Revit add-in log files for diagnostics.",
    visibility: "EscalationVisible",
    requestTypeName: "HostLogsRequest",
    responseTypeName: "HostLogsData",
    searchTerms: ["logs", "tail", "host log", "revit log", "diagnostics"],
  },
} satisfies Readonly<Record<string, BuiltinOperation>>;

export { schemaJsonOf };

export const builtinLocalCatalog: readonly HostLocalCatalogEntry[] = (
  Object.keys(builtinLocalSchemas) as TsOnlyOperationKey[]
).map((key) => {
  const { request, response, ...metadata }: BuiltinOperation = builtinLocalSchemas[key];
  return {
    key,
    origin: "host-local",
    subject: "None",
    touches: "Metadata",
    cardinality: "One",
    needs: "nothing",
    effect: "Read",
    costTier: "Cheap",
    visibility: "DefaultVisible",
    requestTypeName: "NoRequest",
    ...(request ? { requestSchemaJson: schemaJsonOf(request) } : {}),
    responseSchemaJson: schemaJsonOf(response),
    ...metadata,
  };
});

export type TsOnlyOperationSchemas = typeof builtinLocalSchemas;
export type TsOnlyOperationKey = keyof TsOnlyOperationSchemas;
export type AnyOperationKey = HostOperationKey | TsOnlyOperationKey;
export type TsOnlyRequest<K extends TsOnlyOperationKey> = TsOnlyOperationSchemas[K] extends {
  readonly request: infer RequestSchema extends Schema.Schema<any>;
}
  ? SchemaType<RequestSchema>
  : NoRequest;
type TsOnlyResponse<K extends TsOnlyOperationKey> = SchemaType<
  TsOnlyOperationSchemas[K]["response"]
>;

export type OpKey = AnyOperationKey;

export type OpResponseOf<K extends AnyOperationKey> = HostOpResponse<K>;

export type OpCallArgs<K extends AnyOperationKey, Options> =
  {} extends OpRequestOf<K>
    ? [request?: OpRequestOf<K>, options?: Options]
    : [request: OpRequestOf<K>, options?: Options];

export type HostOpResponse<K extends AnyOperationKey> = K extends TsOnlyOperationKey
  ? TsOnlyResponse<K>
  : K extends HostOperationKey
    ? HostOps[K]["response"]
    : never;

export type OpRequestOf<K extends AnyOperationKey> = K extends TsOnlyOperationKey
  ? TsOnlyRequest<K>
  : K extends HostOperationKey
    ? HostOps[K]["request"]
    : never;

type HostProblemDetails = Readonly<Record<string, unknown>>;

export class HostCallError extends Error {
  readonly status: number;
  readonly problem?: HostProblemDetails;

  constructor(message: string, status: number, problem?: HostProblemDetails) {
    super(message);
    this.status = status;
    this.problem = problem;
    this.name = "HostCallError";
  }
}
