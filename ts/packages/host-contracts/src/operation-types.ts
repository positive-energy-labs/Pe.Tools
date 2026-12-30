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
} from "./design-alternatives.ts";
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
  savedRevision: Schema.optional(Schema.NullOr(Schema.Number)),
  documentVersionGuid: Schema.optional(Schema.NullOr(Schema.String)),
  numberOfSaves: Schema.optional(Schema.NullOr(Schema.Number)),
  fingerprint: Schema.optional(Schema.NullOr(Schema.String)),
  linkedSources: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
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
    identifier: "SpaceAsOf",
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
    }).annotate({ identifier: "SpaceAnswerProvenance" }),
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
  ]).annotate({ identifier: "SpaceAnswerSelection" }),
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
]).annotate({ identifier: "SpaceQueryResult" });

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
      cells: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            label: Schema.String,
            kept: Schema.Literals(["work", "record", "setting"]),
          }),
        ),
      ),
      diagnostics: Schema.Array(memberIssueSchema),
    }),
  ),
  kept: Schema.optional(Schema.Record(Schema.String, Schema.String)),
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
  keeps: Schema.String,
});

const podRunsRequestSchema = Schema.Struct({
  pod: Schema.String,
  path: Schema.optional(Schema.NullOr(Schema.String)),
});

const podJobRunnerSchema = Schema.Array(Schema.Literals(["project", "firm"]));
const podJobSchema = Schema.Struct({
  job: Schema.String,
  script: Schema.String,
  pod: Schema.String,
  name: Schema.NullOr(Schema.String),
  when: Schema.String,
  scope: Schema.Literals(["user", "project", "firm"]),
  on: Schema.Boolean,
  runsOnItsOwn: Schema.Boolean,
  why: Schema.NullOr(Schema.String),
  next: Schema.NullOr(Schema.String),
  missed: Schema.NullOr(Schema.String),
  last: Schema.NullOr(
    Schema.Struct({
      at: Schema.String,
      trigger: Schema.String,
      status: Schema.Literals(["running", "succeeded", "failed"]),
      seconds: Schema.Number,
      output: Schema.String,
      error: Schema.NullOr(Schema.String),
    }),
  ),
  webhook: Schema.NullOr(
    Schema.Struct({ url: Schema.String, token: Schema.Literals(["set", "missing"]) }),
  ),
});
const podJobsRequestSchema = Schema.Struct({ pod: Schema.optional(Schema.String) });
const podJobsResponseSchema = Schema.Struct({
  now: Schema.String,
  runner: podJobRunnerSchema,
  jobs: Schema.Array(podJobSchema),
  problems: Schema.Array(Schema.Struct({ pod: Schema.String, message: Schema.String })),
});
const podJobsRunRequestSchema = Schema.Struct({
  job: Schema.String,
  input: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  waitSeconds: Schema.optional(Schema.Number),
});
const podJobsRunResponseSchema = Schema.Struct({ started: Schema.Boolean, job: podJobSchema });
const podJobsSetRequestSchema = Schema.Struct({
  job: Schema.optional(Schema.String),
  on: Schema.optional(Schema.Boolean),
  newWebhookToken: Schema.optional(Schema.Literal(true)),
  runner: Schema.optional(podJobRunnerSchema),
});
const podJobsSetResponseSchema = Schema.Struct({
  runner: podJobRunnerSchema,
  job: Schema.optional(podJobSchema),
  webhookToken: Schema.optional(Schema.String),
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

const zodSide = <A>(schema: z.ZodType): Schema.Codec<A> =>
  Schema.declare((_u: unknown): _u is A => true).check(
    Schema.makeFilter((u) => {
      const parsed = schema.safeParse(u);
      return parsed.success || z.prettifyError(parsed.error);
    }),
  );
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
    displayName: "Build drafted ducts in Revit",
    description:
      "Solve a duct draft with intentJson, convert it on the live level, or Keep a manual conversion. Manual conversion stays replaceable until Keep. Automatic conversion keeps on success. Pin expectedGeneration and expectedTerminalIds to recheck the draft. Optionally name an alternative revision and confirmed rehearsalRunId to compare the real build. Returns a separate build receipt. Synchronization is a separate action.",
    searchTerms: [
      "build ducts",
      "draw ducts",
      "place ducts",
      "route ducts",
      "lay out ductwork",
      "make the draft real",
      "convert the draft",
      "keep the layout",
      "duct layout",
      "run a duct",
    ],
  },
  "pointers.point": {
    request: pointersPointRequestSchema,
    response: pointersDataSchema,
    effect: "SessionWrite",
    displayName: "Point at something for the person",
    description:
      "Highlight a subject or route place for the person in this thread, without changing their selection, URL or camera. target is a SubjectRef code, or the route's attention field text (route:<r>.view fields). It remains until pointers.dismiss; a durable note is a separate findings.say.",
    requestTypeName: "PointersPointRequest",
    responseTypeName: "PointersData",
    searchTerms: [
      "point at",
      "highlight",
      "show me which one",
      "this one",
      "draw attention",
      "mark it on screen",
    ],
  },
  "pointers.list": {
    request: pointersThreadRequestSchema,
    response: pointersDataSchema,
    displayName: "List what is being pointed at",
    description: "List what this thread is pointing at, newest last.",
    requestTypeName: "PointersThreadRequest",
    responseTypeName: "PointersData",
    searchTerms: ["current highlights", "what are you pointing at"],
  },
  "pointers.dismiss": {
    request: pointersDismissRequestSchema,
    response: pointersDataSchema,
    effect: "SessionWrite",
    displayName: "Stop pointing at something",
    description: "Remove one pointer from this thread's list by id.",
    requestTypeName: "PointersDismissRequest",
    responseTypeName: "PointersData",
    searchTerms: ["remove highlight", "clear pointer", "stop highlighting"],
  },
  "host.shell.open": {
    request: hostShellOpenRequestSchema,
    response: hostShellOpenDataSchema,
    effect: "SessionWrite",
    displayName: "Open a file or folder on this computer",
    description:
      "Open an existing absolute file or directory path with the operating system default handler. No Revit session is needed.",
    visibility: "EscalationVisible",
    costTier: "Mutation",
    requestTypeName: "HostShellOpenRequest",
    responseTypeName: "HostShellOpenData",
    searchTerms: [
      "open file",
      "open folder",
      "show in explorer",
      "open pdf",
      "open in excel",
      "open with default app",
      "reveal file",
    ],
  },
  "pod.list": {
    request: podListRequestSchema,
    requestTypeName: "NoRequest",
    response: Schema.Union([podListResponseSchema, podListIdentityResponseSchema]),
    displayName: "List installed Pods",
    description:
      "Every installed pod under Pods in the content home: manifest id, name, version, folder, entrypoints, members with sha256 and $schema, and each declared cell; kept says in words where each sort of cell keeps its values, who sees them and what clears them. Members only — runs under output/ answer to pod.runs, and what runs on its own answers to pod.jobs. Diagnostics cover the manifest only; a bad member never hides its siblings.",
    responseTypeName: "PodList",
    searchTerms: [
      "my tools",
      "installed tools",
      "which pods",
      "team tools",
      "shared tools",
      "what is installed",
      "my tool is gone",
      "vanished",
      "disappeared",
      "where did my tool go",
    ],
  },
  "pod.capture": {
    request: podCaptureRequestSchema,
    response: podCaptureResponseSchema,
    displayName: "Read everything a Pod would run",
    description:
      "One installed pod's frozen execution input by manifest id: admitted member bytes (memberBundle), entrypoints and canonical contribution keys, read once from its admitted package. A pod with error diagnostics refuses. No Revit session is needed.",
    visibility: "ExpertOnly",
    requestTypeName: "PodCaptureRequest",
    responseTypeName: "PodCapture",
    searchTerms: ["pod contents", "pod source", "what is in this tool", "entrypoints"],
  },
  "pod.promote": {
    request: podPromoteRequestSchema,
    response: podPromoteResponseSchema,
    effect: "SessionWrite",
    displayName: "Turn a Page into a shareable Pod",
    description:
      "Move a scratch Page (Pages/<page>/ in the content home) into a new pod <id> as pages/<page>/, byte for byte, so it can be given scripts and shared. The HTML is never rewritten; the scratch Page is removed once the pod holds it; the pod.json it writes declares no cells, so the Page remembers nothing until you add them. Returns the promoted Page's key, and where a cell would keep a value, who sees it and what clears it.",
    costTier: "Mutation",
    requestTypeName: "PodPromoteRequest",
    responseTypeName: "PodPromote",
    searchTerms: [
      "share",
      "share with my team",
      "share this tool",
      "make it reusable",
      "publish",
      "give it to a coworker",
      "turn into a pod",
    ],
  },
  "pod.runs": {
    request: podRunsRequestSchema,
    response: podRunsResponseSchema,
    displayName: "See what a Pod ran and what it produced",
    description:
      "One pod's run receipts in this machine's state (Runs/<pod id>/<runId>/), newest first, optionally narrowed to one member path. A run folder with no readable receipt still lists, with the reason.",
    requestTypeName: "PodRunsRequest",
    responseTypeName: "PodRuns",
    searchTerms: [
      "run history",
      "past runs",
      "did it run",
      "last run",
      "output",
      "job results",
      "did the job run",
      "hasn't shown up",
      "didn't run",
      "end of day summary",
      "errors every time",
    ],
  },
  "pod.jobs": {
    request: podJobsRequestSchema,
    response: podJobsResponseSchema,
    displayName: "Pod Jobs: what runs on its own",
    description:
      "Every job on this computer: a TypeScript entrypoint in a Pod's pod.json that declares everyMinutes, at {time, weekdays, catchUp} or on [wake, tray.idle, revit.sync, webhook]. Each answers when it runs in words, whether it is on, whether it runs on its own here and why not, the next clock run, a run that was missed, and the last run: when, what started it, succeeded or failed, how long, the last text it printed and its error. Jobs run with Revit closed; they need this computer on and Pe running. A run this computer slept through is made up late unless catchUp is false; a failed run is not retried, so run it with pod.jobs.run. problems lists entrypoints pod.json declares wrongly, which is why a job you wrote is not listed. Every past run is an activity row (shell.activity, kinds automation.run and automation.failed). Only Pods in your own and the firm folder run jobs; a Pod kept in a project folder does not. No Revit session is needed.",
    requestTypeName: "PodJobsRequest",
    responseTypeName: "PodJobs",
    searchTerms: [
      "job",
      "jobs",
      "automation",
      "automatic",
      "automatically",
      "schedule",
      "scheduled",
      "recurring",
      "every day",
      "every week",
      "every monday",
      "nightly",
      "timer",
      "cron",
      "background",
      "webhook",
      "after sync",
      "did it run",
      "last run",
      "failed",
      "next run",
    ],
  },
  "pod.jobs.run": {
    request: podJobsRunRequestSchema,
    response: podJobsRunResponseSchema,
    effect: "SessionWrite",
    costTier: "Mutation",
    displayName: "Start a Pod Job by Hand",
    description:
      "Start one job now, exactly as its schedule would: no Revit needed, input reaches it as one JSON argument with trigger 'manual' plus your input, and the result is kept as its last run and as an activity row. Waits up to waitSeconds (20 by default, at most 110) and answers the job as pod.jobs does; status 'running' means it is still going, so read pod.jobs later. A job already running is not started twice (started false). Use it to retry a failed or missed run, or to prove a new job end to end. To try a script as yourself and see everything it prints, run its script key instead.",
    requestTypeName: "PodJobsRunRequest",
    responseTypeName: "PodJobsRun",
    searchTerms: [
      "job",
      "start the job",
      "kick off",
      "retry",
      "rerun",
      "automation",
      "scheduled check",
      "without waiting",
    ],
  },
  "pod.jobs.set": {
    request: podJobsSetRequestSchema,
    response: podJobsSetResponseSchema,
    effect: "SessionWrite",
    costTier: "Mutation",
    displayName: "Pause, Resume or Stop a Pod Job",
    description:
      "Change how jobs run on this computer. on false turns one job off here until it is turned on again, and stops a run in flight; on true resumes it. newWebhookToken makes the secret a caller must send to the job's web address (Authorization: Bearer <token>, or x-pe-signature-256: sha256=<HMAC of the body>); it is answered once and replaces the old one. runner names the scopes this computer runs for everyone: a job with scope firm or project runs only on a computer enrolled here, while scope user runs on every computer that has the Pod. To remove a job for good, delete its entrypoint from pod.json. Answers the job as pod.jobs does.",
    requestTypeName: "PodJobsSetRequest",
    responseTypeName: "PodJobsSet",
    searchTerms: [
      "job",
      "pause",
      "resume",
      "stop",
      "turn off",
      "disable",
      "enable",
      "cancel",
      "automation",
      "schedule",
      "webhook token",
      "runner",
    ],
  },
  "pod.member.read": {
    request: podMemberSchema,
    response: podMemberReadResponseSchema,
    displayName: "Read a file in a Pod",
    description: "Read one pod member's exact text and sha256, addressed as { pod, path }.",
    requestTypeName: "PodMember",
    responseTypeName: "PodMemberRead",
    searchTerms: ["read pod file", "open a spec", "show a tool's file"],
  },
  "pod.member.write": {
    request: podMemberWriteRequestSchema,
    response: podMemberWrittenSchema,
    effect: "SessionWrite",
    displayName: "Add a new file to a Pod",
    description:
      "Create a new pod member; refuses an existing path. Returns the written sha256. Capture and save-as-new use this.",
    visibility: "EscalationVisible",
    costTier: "Mutation",
    requestTypeName: "PodMemberWriteRequest",
    responseTypeName: "PodMemberWritten",
    searchTerms: ["new pod file", "add a spec", "create a file in a tool"],
  },
  "pod.member.save": {
    request: podMemberSaveRequestSchema,
    response: podMemberWrittenSchema,
    effect: "SessionWrite",
    displayName: "Save a change to a Pod file",
    description:
      "Overwrite an existing pod member only when expectedSha256 names its current bytes. Returns the new sha256.",
    visibility: "EscalationVisible",
    costTier: "Mutation",
    requestTypeName: "PodMemberSaveRequest",
    responseTypeName: "PodMemberWritten",
    searchTerms: ["save pod file", "edit a spec", "update a tool's file", "overwrite"],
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
    displayName: "Read which Page is on the Revit toolbar",
    description: "Resolve the configured toolbar Page in each tier for the requested document.",
    costTier: "Bounded",
    requestTypeName: "RibbonReadRequest",
    responseTypeName: "RibbonReadData",
    searchTerms: ["toolbar", "ribbon", "buttons", "what is on the toolbar", "firm toolbar"],
  },
  "settings.tiers.read": {
    request: settingsTiersReadRequestSchema,
    response: settingsTiersDataSchema,
    displayName: "Read a setting at firm, project and user level",
    description:
      "Read Settings/<owner>.json from the user home, the target model's project home and the firm home. Each tier names its home, or says why none was found; the most specific tier that states a value serves it.",
    requestTypeName: "SettingsTiersReadRequest",
    responseTypeName: "SettingsTiersData",
    searchTerms: [
      "settings",
      "firm standard",
      "firm setting",
      "project setting",
      "my setting",
      "what is the standard",
      "default",
      "criteria",
      "preferences",
      "where is this set",
    ],
  },
  "settings.tiers.write": {
    request: settingsTiersWriteRequestSchema,
    response: settingsTiersWrittenSchema,
    effect: "SessionWrite",
    displayName: "Save a setting for the firm, a project or yourself",
    description:
      "Save a value at { owner, tier, path } or apply a changes list together in one Settings/<owner>.json file. The expectedSha256 must name the file's current bytes (null: no file yet). A null value removes it from the tier. One home-write receipt records the file, the writer and the prior bytes.",
    visibility: "EscalationVisible",
    costTier: "Mutation",
    requestTypeName: "SettingsTiersWriteRequest",
    responseTypeName: "SettingsTiersWritten",
    searchTerms: [
      "change a setting",
      "set the firm standard",
      "project override",
      "save a preference",
      "change the default",
      "update standards",
      "criteria",
    ],
  },
  "host.topology": {
    response: hostTopologyDataSchema,
    displayName: "See everything connected: Pe and every Revit",
    description:
      "The operator's map in one snapshot: host identity/health plus every connected Revit session (custody, lane, pe-sdk session id, pid, open documents). Replaces the host.status + bridge.sessions.list join; observedAtUtc stamps freshness (host clock).",
    responseTypeName: "HostTopologyData",
    searchTerms: [
      "can't see my revit",
      "is revit connected",
      "what is connected",
      "which revit",
      "open models",
      "all sessions",
      "what is open",
      "overview",
    ],
  },
  "host.status": {
    response: hostProbeDataSchema,
    displayName: "Check whether Pe is working",
    description:
      "Host process health: contract versions, bridge connectivity, lane, and agent-runtime availability.",
    visibility: "ExpertOnly",
    responseTypeName: "HostProbeData",
    searchTerms: [
      "pe is broken",
      "nothing works",
      "not working",
      "is pe running",
      "health",
      "status",
      "diagnose",
      "troubleshoot",
      "disconnected",
      "what is wrong",
      "host",
      "version",
      "update",
    ],
  },
  "bridge.sessions.summary": {
    response: hostSessionSummaryDataSchema,
    displayName: "Read the active Revit session",
    description:
      "Active Revit session summary: open document, available modules, and runtime assemblies.",
    visibility: "EscalationVisible",
    responseTypeName: "HostSessionSummaryData",
    searchTerms: [
      "active revit",
      "current session",
      "active document",
      "what is loaded",
      "modules",
    ],
  },
  "bridge.sessions.list": {
    response: bridgeSessionsListSchema,
    displayName: "List connected Revits",
    description: "All connected Revit bridge sessions (process id, version, open documents).",
    visibility: "ExpertOnly",
    responseTypeName: "BridgeSessionsListData",
    searchTerms: [
      "connected revit",
      "which revit",
      "is revit open",
      "running revit",
      "sessions",
      "versions open",
    ],
  },
  "space.query": {
    request: spaceQueryRequestSchema,
    response: spaceQueryResultSchema,
    displayName: "Ask what fits, what is in the way, and what is nearby",
    description:
      "See the building as geometry: will a run fit and what blocks it (sweep), find a clear path between two ports (route), every element reaching into a box, such as the access clearance in front of a unit (corridor), counts of what is in a box by category and source, links included (census), what a point sits above and below, including floor-to-ceiling height (probe), the outlines crossing a height band for drawing a plan (slice), which solid holds a point (containment), and a drawable 3D projection (scene). Coordinates are feet in the model's internal frame. The question field carries a worked example of each. Give documentKey and a question. With the model open in Revit the answer is checked against it as it stands now and reads only the region the question needs, so the first ask of a region can take a minute and later asks are instant; after the model changes, the next ask reads again. With the model closed the answer comes from the newest capture kept on this computer. asOf and provenance.observedAt say which, on every answer. status gap means no part was answered: gap.reason gives the cause and the next step, and a sweep verdict other than full-clear or full-blocked is not a fit. To ask about an unbuilt design instead of the model, add alternative { id, revision }; add alternative.rehearsal (a run id from rehearsal.run) to read what Revit built inside that rehearsal. To ask about an exact earlier capture, give observationId, observationIds or basis. While a History point is held, a question asked before that point returns its saved answer and any other is answered over that point's evidence without reading Revit.",
    costTier: "Expensive",
    requestTypeName: "SpaceQueryRequest",
    responseTypeName: "SpaceQueryResult",
    searchTerms: [
      "will it fit",
      "fit",
      "clearance",
      "headroom",
      "above the ceiling",
      "plenum",
      "room for a duct",
      "in the way",
      "obstruction",
      "obstacle",
      "clash",
      "collision",
      "interference",
      "hit a beam",
      "crashing into",
      "crossing",
      "tight",
      "how much space",
      "find a route",
      "path",
      "what is above",
      "what is below",
      "what is near",
      "structure",
      "beams",
      "coordination",
      "hit",
      "hitting",
      "running into",
      "steel",
      "clear",
      "in front of",
      "corridor",
      "hallway",
      "inches",
    ],
  },
  "document.sync.compare": {
    request: syncCompareRequestSchema,
    response: syncCompareResultSchema,
    displayName: "See what changed between two syncs",
    description:
      "Compare the physical inventories two synchronize attempts retained, by sync id, with Revit open or closed. Returns elements that arrived, departed, moved or changed version by unique ID; a moved one carries the box it left (from) and the box it is in (to), in feet. To show what moved as a picture, draw both boxes as SVG in a Page: pe_do kind page answers with its capturePath. Equal content means equal observed inventory, never the same version or a parent. A sync that retained no capture, or whose bytes are missing, is a dated gap; two captures of different scopes refuse. Never asks Revit.",
    costTier: "Bounded",
    requestTypeName: "SyncCompareRequest",
    responseTypeName: "SyncCompareResult",
    searchTerms: [
      "what changed",
      "what moved",
      "what did they change",
      "since yesterday",
      "since last sync",
      "since last week",
      "overnight",
      "added",
      "deleted",
      "removed",
      "architect changed",
      "diff",
      "difference",
      "compare syncs",
      "model history",
    ],
  },
  "document.sync.impact": {
    request: syncImpactRequestSchema,
    response: syncImpactResultSchema,
    displayName: "See which designs a sync affects",
    description:
      "Given two sync ids (possibly from two locals of one central) and the document whose alternatives to check, compare the two retained captures by element uniqueId and report which alternatives the arrived, departed, moved or changed elements reach, and why: a proposal that edits the element, a kept crossing pin whose subject or recorded obstruction it is, or a clearance sweep of the pin's path or a proposed run, replayed offline through Pe.Space over the observed Space capture at the later sync's own whole basis (or an observationId of exactly that basis; a capture of another revision or document is observationGap, a rehearsal refuses), that the element now blocks or, only on a conclusive full-clear, no longer blocks. evaluationScope observed-post-sync-path: each pin path and proposed round run is swept alone; moves, removals, replacements, boxes and rectangular runs are not applied and are listed in unknowns. Each finding names the uniqueId, elementId, change, alternative, edit or pin and the verdict and clearance. The document must be the later sync's or a local of the same central (selection.document-mismatch, 409). A sync with no retained capture is a dated gap; unreadable proposals or pins, incomplete sweeps (sampled-gap, unknown, a capped witness list) and caller-measured pins are unknowns, and no alternative is called unaffected while any remains. Never asks Revit.",
    costTier: "Bounded",
    requestTypeName: "SyncImpactRequest",
    responseTypeName: "SyncImpactResult",
    searchTerms: [
      "does the change affect my design",
      "did that break my layout",
      "impact of a sync",
      "affected",
      "blocked route",
      "what does this change hit",
    ],
  },
  "decision.compare": {
    request: decisionCompareRequestSchema,
    response: decisionCompareResultSchema,
    displayName: "Compare two versions of a design",
    description:
      "Compare two sides of one document by actual values: each side is exactly one selection, a History point { kind: point, pointId }, an alternative { kind: alternative, alternativeId, revision? (latest when omitted) } or today { kind: live, document? }. Each side returns its actual Work documents (key, revision, sha256, doc), its kept crossing pins with the host-derived verdict, clearance and obstructions plus any unreadable evidence (a point holds only pins committed before its seal), an alternative's kept schedule readings (verified, missing or corrupt) and rehearsals (state, reason, systems, restoration), and, when question (a space.query question) is given, that question answered offline on the side: a point over its own sealed evidence, an alternative over its base point plus its space-proposals (origin proposed; Revit's rehearsal is rehearsalStanding), live over the uniquely matching open copy or a dated last capture when closed. Multiple copies without a unique target give an ambiguous-opening gap (never acquiring; its basisId names exactly the captures that answered). diff.workChanges lists added, removed and changed paths per Work with both values; diff.measurementChanges compares pin verdicts, rehearsal standing and the spatial answer of any kind (status, gap and the whole answer without timings). A side never reads another side's state; a point, alternative or live side of another document refuses selection.document-mismatch (409) before anything is read. Never acquires geometry or changes the model: a live side makes one lightweight space-status read of the open copy's sources (its links, placements and revisions) to decide which captures stand for it now, and gaps when Revit cannot report them.",
    costTier: "Bounded",
    requestTypeName: "DecisionCompareRequest",
    responseTypeName: "DecisionCompareResult",
    searchTerms: [
      "compare options",
      "option a or b",
      "which is better",
      "two layouts",
      "side by side",
      "what if",
      "alternative",
      "before and after",
      "difference between",
    ],
  },
  "alternatives.list": {
    ...zodOperation(alternativeListRequestSchema, alternativeListSchema),
    displayName: "List the design options kept for a model",
    searchTerms: [
      "what options did we have",
      "design options",
      "options for this job",
      "alternatives",
      "schemes",
      "what did we try",
      "other layouts",
    ],
    description:
      "List the design options kept for a document, with Revit open or closed: name, alternativeId, latest revision, the History point each started from, its parent option and what was adopted. An empty list means none was made yet: op:alternatives.fork starts one.",
    requestTypeName: "AlternativeListRequest",
    responseTypeName: "AlternativeListResult",
  },
  "alternatives.get": {
    ...zodOperation(alternativeGetRequestSchema, alternativeViewSchema),
    displayName: "Read one design option and what it holds",
    searchTerms: [
      "what is in the option",
      "the second option",
      "show me option B",
      "open an option",
      "alternative",
      "scheme",
    ],
    description:
      "Read one design option with everything it holds: docs are its tool Work documents, and the space-proposals document is its proposed geometry. gaps names what can no longer be read.",
    requestTypeName: "AlternativeGetRequest",
    responseTypeName: "AlternativeView",
  },
  "alternatives.fork": {
    ...zodOperation(alternativeForkRequestSchema, alternativeViewSchema),
    displayName: "Start a design option without touching the model",
    searchTerms: [
      "what if",
      "try a different layout",
      "do not touch my model",
      "another way to run it",
      "three ways",
      "give me options",
      "alternative",
      "scheme",
      "try it without changing the model",
    ],
    description:
      "Start a named design option from today, from a saved History point or from another option, without changing the model or the live design. Then put a proposal in it with op:alternatives.edit, ask op:space.query about it with alternative { id: alternativeId, revision }, compare it with op:decision.compare, try it in Revit with op:rehearsal.run, and keep it with op:alternatives.adopt.",
    effect: "SessionWrite",
    requestTypeName: "AlternativeForkRequest",
    responseTypeName: "AlternativeView",
  },
  "alternatives.edit": {
    ...zodOperation(alternativeEditRequestSchema, alternativeViewSchema),
    displayName: "Change a design option",
    searchTerms: [
      "revise an option",
      "update the option",
      "put a proposal in an option",
      "move it in the option",
      "alternative",
      "scheme",
    ],
    description:
      "Save a new revision of a design option: geometry it proposes to add, move, remove or replace, or changed tool Work. Nothing changes in Revit or in the live design. Returns the option at its new revision.",
    effect: "SessionWrite",
    requestTypeName: "AlternativeEditRequest",
    responseTypeName: "AlternativeView",
  },
  "alternatives.adopt": {
    ...zodOperation(alternativeAdoptRequestSchema, alternativeAdoptResultSchema),
    displayName: "Go with a design option",
    searchTerms: [
      "go with option B",
      "pick an option",
      "adopt",
      "use that one",
      "keep that option",
      "choose the layout",
      "alternative",
    ],
    description:
      "Adopt one design option: its tool Work goes live. Proposed geometry stays unbuilt in Revit, listed in skipped. kind conflicts wrote nothing, since live values changed too: send again with a resolution for each.",
    effect: "SessionWrite",
    requestTypeName: "AlternativeAdoptRequest",
    responseTypeName: "AlternativeAdoptResult",
  },
  "rehearsal.run": {
    ...rehearsal,
    displayName: "Try a design change in Revit, then roll it back",
    searchTerms: [
      "try it",
      "what if",
      "test a change",
      "dry run",
      "rehearse",
      "try a different layout",
      "see if it works",
      "without keeping it",
      "option",
    ],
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
    displayName: "Read the Pe and Revit logs",
    description: "Tail the host and Revit add-in log files for diagnostics.",
    visibility: "EscalationVisible",
    requestTypeName: "HostLogsRequest",
    responseTypeName: "HostLogsData",
    searchTerms: [
      "logs",
      "log",
      "error log",
      "errors",
      "what went wrong",
      "why did it fail",
      "crash",
      "exception",
      "stack trace",
      "debug",
    ],
  },
} satisfies Readonly<Record<string, BuiltinOperation>>;

export { schemaJsonOf, spaceQuestionExamples };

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
