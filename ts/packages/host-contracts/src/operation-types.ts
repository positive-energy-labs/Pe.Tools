import { z } from "zod";
import {
  buildReceiptSchema,
  placementBuildInputSchema,
  type BuildReceipt,
} from "./build-receipt.ts";
import { Schema } from "effect";
import {
  hostAnswerNatives,
  hostAnswerRows,
  type RehearsalAnswer,
} from "../generated/host-answers.generated.ts";
export { hostAnswerFreeText } from "../generated/host-answers.generated.ts";
import { type HostOps, type RevitDetailSpaceScene } from "../generated/host-ops.generated.ts";
import {
  bridgeDocumentSnapshotSchema,
  hostRuntimeAssemblyDataSchema,
  type HostOperationDefinition,
} from "./contracts/index.ts";
import { bridgeDocumentLineageEventSchema } from "./contracts/session-contracts.ts";

/** Bridge op keys, sourced from the checked-in live-session typegen output. */
export type HostOperationKey = keyof HostOps;

type NoRequest = Record<string, never> | undefined;
type SchemaType<T extends Schema.Schema<any>> = Schema.Schema.Type<T>;

// --- APS auth (TS-owned ops) ---------------------------------------------------

const apsAuthFlowKindSchema = Schema.Literals(["TwoLegged", "ThreeLeggedConfidential"]);

const apsScopeProfileSchema = Schema.Literals([
  "ParameterService",
  "AutomationManagement",
  "AutomationUserContext",
  "AutomationArtifactStorage",
]);

const apsTokenRequestSchema = Schema.Struct({
  explicitScopes: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  flowKind: Schema.optional(apsAuthFlowKindSchema),
  scopeProfile: Schema.optional(apsScopeProfileSchema),
});

export const apsPersistedTokenStatusSchema = Schema.Struct({
  exists: Schema.Boolean,
  expiresAtUtc: Schema.optional(Schema.NullOr(Schema.String)),
  flowKind: apsAuthFlowKindSchema,
  hasRefreshToken: Schema.Boolean,
  scopeProfile: apsScopeProfileSchema,
});

export const apsTokenResultSchema = Schema.Struct({
  accessToken: Schema.String,
  expiresAtUtc: Schema.String,
  flowKind: apsAuthFlowKindSchema,
  scopeProfile: apsScopeProfileSchema,
});

export const apsLogoutResultSchema = Schema.Struct({
  loggedOut: Schema.Boolean,
});

// --- Space (TS-owned dated replay) ---------------------------------------------------------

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

/**
 * `space.query` input. The document and dated selector live here, never in an outer live-session
 * target. An alternative computes over the base point's model state plus the revision's proposed
 * edits; naming one of its confirmed rehearsals (`alternative.rehearsal`, a run id) reads instead
 * the region Revit captured inside that rehearsal, labelled `rehearsed`. Otherwise `observationId` or `observationIds` is exact and `basis` matches all four fields. With no selector,
 * `documentKey` asks live (the open document's exact opening; see `answerSpace`). Under a
 * History point (`x-pe-history-point`) a question the document asked before the point returns its
 * saved answer unchanged; any other is a new answer over that point's own evidence (every capture
 * of the model state it was sealed at, when none is named), labelled `analysis`. `intent: "saved"`
 * refuses anything but the saved answer matching every selector; `intent: "analysis"` skips it and
 * may name later evidence of the point's own model state. `question` is
 * C# `SpaceReplayQuestion`, every payload passed through: Pe.Space validates and bounds it.
 */
const spaceQuestionKindSchema = Schema.Literals([
  "route",
  "clearance",
  "containment",
  "corridor",
  "census",
  "slice",
  "probe",
  "sweep",
  "scene",
]);
const alternativeSelector = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
const proposalExclusions = Schema.optional(Schema.Array(Schema.String));
const spaceQueryRequestSchema = Schema.Struct({
  alternative: Schema.optional(
    Schema.Struct({
      ...alternativeSelector.fields,
      rehearsal: Schema.optional(Schema.String.check(Schema.isUUID())),
    }),
  ),
  documentKey: Schema.optional(Schema.String),
  observationId: Schema.optional(Schema.String),
  observationIds: Schema.optional(Schema.Array(Schema.String)),
  basis: Schema.optional(spaceBasisSchema),
  intent: Schema.optional(Schema.Literals(["saved", "analysis"])),
  question: Schema.Struct({
    kind: spaceQuestionKindSchema,
    proposalExclusions,
    route: Schema.optional(Schema.Unknown),
    clearance: Schema.optional(Schema.Unknown),
    containment: Schema.optional(Schema.Unknown),
    corridor: Schema.optional(Schema.Unknown),
    census: Schema.optional(Schema.Unknown),
    slice: Schema.optional(Schema.Unknown),
    probe: Schema.optional(Schema.Unknown),
    sweep: Schema.optional(Schema.Unknown),
    scene: Schema.optional(Schema.Unknown),
  }),
});

/** `document.sync.compare`: two sync occurrence IDs (the Timeline's sync rows), compared from host storage. */
const syncCompareRequestSchema = Schema.Struct({ before: Schema.String, after: Schema.String });
const syncElementSchema = Schema.Struct({ uniqueId: Schema.String, elementId: Schema.Number });
const syncCompareResultSchema = Schema.Struct({
  status: Schema.Literals(["compared", "gap"]),
  /** SDK Source of the later capture: a picture outlines only instances of this Source. */
  afterSource: Schema.NullOr(Schema.String),
  arrived: Schema.Array(syncElementSchema),
  departed: Schema.Array(syncElementSchema),
  moved: Schema.Array(syncElementSchema),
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
  status: Schema.Literals(["answered", "gap"]),
  liveSession: Schema.Null,
  provenance: Schema.NullOr(
    Schema.Struct({
      /** The newest capture of the answer's evidence set. */
      observationId: Schema.String,
      /** Every capture of the one model state the answer composed, sorted. */
      observationIds: Schema.Array(Schema.String),
      observedAt: Schema.String,
      basis: spaceBasisSchema,
      ruleVersion: Schema.NullOr(Schema.String),
      sources: Schema.NullOr(Schema.Array(Schema.Unknown)),
      proposalExclusions,
    }),
  ),
  gap: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  /** How this side used evidence: its point (if any) and later evidence an analysis admitted. */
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
    /** The region one confirmed rehearsal of the alternative revision captured: trial, not reality. */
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
/**
 * The scene arm's answer: the host-published projection. `spaceSceneAnswerSchema` (agent/space-pin)
 * validates it at its one producer; this declaration only types the arm (no runtime decode here).
 * The type stays anonymous: a generated product table spreads these schemas, and its declaration
 * names every type it carries (a private named interface cannot be named there, TS4023).
 */
const spaceSceneAnswer = Schema.declare(
  (
    u: unknown,
  ): u is {
    readonly artifact: RevitDetailSpaceScene.Res.Response;
    readonly omissions: ReadonlyArray<RevitDetailSpaceScene.Artifact.CoverageGap>;
  } => typeof u === "object" && u !== null && "artifact" in u && "omissions" in u,
);
/** `kind` echoes the question, so the scene arm's answer is typed by its one producer. */
const spaceQueryResultSchema = Schema.Union([
  Schema.Struct({
    ...spaceQueryCommon,
    kind: Schema.Literal("scene"),
    answer: Schema.NullOr(spaceSceneAnswer),
  }),
  Schema.Struct({
    ...spaceQueryCommon,
    kind: Schema.Literals([
      "route",
      "clearance",
      "containment",
      "corridor",
      "census",
      "slice",
      "probe",
      "sweep",
    ]),
    answer: Schema.Unknown,
  }),
]);

// --- J10: Decision Compare and sync impact (host storage and offline Pe.Space only) ------------

const uuid = Schema.String.check(Schema.isUUID());
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** `agent/route-state.ts` `WorkKey`: a Work bound to a document or a home file. */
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
// A side without a spatial question still names its unresolved opening and the available copies.
const sideGapSchema = Schema.Union([
  Schema.Struct({
    ...sideGap,
    kind: Schema.Literals(["ambiguous-opening", "stale-opening"]),
    openings: Schema.Array(spaceBasisSchema.fields.fence),
  }),
  Schema.Struct(sideGap),
]);

/**
 * `decision.compare`: each side is ONE J2 selection, resolved by the one selection owner
 * (`compareDecisions`, `@pe/host-core/selection`) that the web Compare view and Pea both call.
 */
const compareSideSchema = Schema.Union([
  /** An immutable History point (`?at=`): its captured Work, its sealed evidence and pins. */
  Schema.Struct({ kind: Schema.Literal("point"), pointId: Schema.NonEmptyString }),
  /** A named alternative at one exact revision (the latest when omitted). */
  Schema.Struct({
    kind: Schema.Literal("alternative"),
    alternativeId: uuid,
    revision: Schema.optional(count),
  }),
  /** Today: live Work at its current revisions and the newest observed Space state. */
  Schema.Struct({ kind: Schema.Literal("live"), document: Schema.optional(Schema.String) }),
]);
const decisionCompareRequestSchema = Schema.Struct({
  /** The document both sides belong to; a point or alternative of another refuses (409). */
  document: Schema.String,
  left: compareSideSchema,
  right: compareSideSchema,
  /** A `space.query` question, answered offline on each side. */
  question: Schema.optional(spaceQueryRequestSchema.fields.question),
});
const rehearsalStateSchema = Schema.Literals(["confirmed", "cancelled", "refused", "incident"]);
const compareViewSchema = Schema.Struct({
  side: Schema.Struct({
    selection: compareSideSchema,
    /**
     * "History point …", "Alternative B r2"; a live side says "Live" only while Revit holds the
     * document open, else "Last captured <time>, opening <id>" or "Not open in Revit, never captured".
     */
    label: Schema.String,
    /**
     * What the side's Work and spatial answer stand on: `observed` captures (a point, live) or an
     * alternative's `proposed` edits over its base point. Revit's rehearsal is `rehearsalStanding`.
     */
    origin: Schema.Literals(["observed", "proposed"]),
    /** An alternative revision's standing rehearsal (its confirmed run, else its newest); null if none. */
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
    /** The Space model state the side's evidence belongs to; null when none is attested. */
    basisId: Schema.NullOr(Schema.String),
    /** When the side was sealed, revised or (live) read. */
    atMs: count,
    gaps: Schema.Array(sideGapSchema),
  }),
  /** Each Work document exactly as the side holds it; revision null for an alternative's own. */
  work: Schema.Array(
    Schema.Struct({
      key: workKeyShape,
      revision: Schema.NullOr(count),
      sha256: Schema.String,
      doc: Schema.Unknown,
    }),
  ),
  /** Kept crossing pins (`space.pin-read`): the host-derived measurement and unreadable evidence. */
  pins: Schema.Array(Schema.Struct({ pin: Schema.Unknown, gaps: Schema.Array(Schema.Unknown) })),
  /** The schedule readings an alternative revision keeps as evidence, each verified or its gap. */
  scheduleReadings: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      state: Schema.Literals(["verified", "missing", "corrupt"]),
    }),
  ),
  /** An alternative side's kept rehearsals, newest first; empty for any other side. */
  rehearsals: Schema.Array(
    Schema.Struct({
      run: uuid,
      state: rehearsalStateSchema,
      claimed: rehearsalStateSchema,
      reason: Schema.NullOr(Schema.String),
      method: Schema.NullOr(Schema.Literals(["in-place", "detached-worker"])),
      recipeSha256: Schema.String,
      systems: Schema.Array(Schema.Unknown),
      restorationConfirmed: Schema.Boolean,
      observationId: Schema.NullOr(Schema.String),
      recordedMs: count,
      /** This run is the revision's answer (its newest confirmed run). */
      answering: Schema.Boolean,
    }),
  ),
  /** `space.query`'s own result on this side; null when no question was asked. */
  spatialAnswer: Schema.NullOr(spaceQueryResultSchema),
});
const decisionCompareResultSchema = Schema.Struct({
  document: Schema.String,
  left: compareViewSchema,
  right: compareViewSchema,
  diff: Schema.Struct({
    /** Leaf paths per Work, joined by Work address, with both actual values. */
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
    /**
     * A pin's verdict, a rehearsal's standing or the spatial answer, each side as measured. A
     * spatial side is `{ status, gap, answer }`: the whole answer of the question's kind with its
     * timings removed, so any substantive difference (a section's elements, a probe's hit) changes.
     */
    measurementChanges: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["pin", "rehearsal", "spatial"]),
        /** The pin id, `rehearsal`, or the question kind. */
        subject: Schema.String,
        left: Schema.Unknown,
        right: Schema.Unknown,
        changed: Schema.Boolean,
      }),
    ),
  }),
});

/**
 * `document.sync.impact`: what two syncs changed, joined by element `uniqueId` only, and which
 * alternatives of one document that change reaches, swept again offline over the capture at the
 * later sync's own basis. A missed capture or a missing post-sync picture is named, never clear.
 */
const syncImpactRequestSchema = Schema.Struct({
  /** Sync occurrence IDs (the Timeline's sync rows); they may come from two locals of one central. */
  before: uuid,
  after: uuid,
  /** The document whose alternatives are checked (each at its latest revision). */
  document: Schema.String,
  /** The post-sync Space capture to sweep; by default the captures at the later sync's own basis. */
  observationId: Schema.optional(Schema.String),
});
const sweepVerdictSchema = Schema.Literals([
  "full-clear",
  "full-blocked",
  "sampled-gap",
  "unknown",
]);
/** A clearance sweep of one kept pin's path, or one proposed run, over the post-sync capture. */
const sweepCheckSchema = Schema.Struct({
  kind: Schema.Literals(["pin", "edit"]),
  /** The pin id or the proposal edit id. */
  id: Schema.String,
  status: Schema.Literals(["answered", "gap"]),
  verdict: Schema.NullOr(sweepVerdictSchema),
  minClearanceFt: Schema.NullOr(Schema.Number),
  /** Every blocking host element's unique id, nearest first. */
  obstructions: Schema.Array(Schema.String),
  gap: Schema.NullOr(Schema.String),
});
const impactAlternativeSchema = Schema.Struct({
  id: uuid,
  name: Schema.String,
  revision: count,
  basePointId: Schema.String,
});
/** One reason an alternative is affected, naming the synced element and what it reaches. */
const impactFindingSchema = Schema.Struct({
  uniqueId: Schema.String,
  elementId: Schema.Number,
  change: Schema.Literals(["arrived", "departed", "moved", "changed"]),
  /**
   * `edit-subject`: a proposal edits the element; `pin-subject` / `pin-obstruction`: a kept pin's
   * subject or recorded obstruction is it; `now-blocks`: the post-sync sweep is blocked by it;
   * `now-clears`: it blocked the pin when pinned and the post-sync sweep no longer names it.
   */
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
    /**
     * What the sweeps prove: each kept pin path and proposed round run alone, over the observed
     * post-sync capture. Other proposed edits are not applied there; each is listed in `unknowns`.
     */
    evaluationScope: Schema.Literal("observed-post-sync-path"),
    afterBasis: spaceBasisSchema,
    arrived: syncCompareResultSchema.fields.arrived,
    departed: syncCompareResultSchema.fields.departed,
    moved: syncCompareResultSchema.fields.moved,
    changed: syncCompareResultSchema.fields.changed,
    unchanged: count,
    /** The post-sync captures every sweep used; null when none could be selected. */
    observation: Schema.NullOr(
      Schema.Struct({ observationIds: Schema.Array(Schema.String), observedAt: Schema.String }),
    ),
    /** Why nothing was swept again: no capture at the later sync's basis, or its gap. */
    observationGap: Schema.NullOr(Schema.String),
    affectedAlternatives: Schema.Array(
      Schema.Struct({
        alternative: impactAlternativeSchema,
        findings: Schema.NonEmptyArray(impactFindingSchema),
        checks: Schema.Array(sweepCheckSchema),
        /** What stays unresolved beside the findings: unreadable inputs, unchecked edits, sweeps. */
        unknowns: Schema.Array(Schema.String),
      }),
    ),
    /** The rest: `unaffected` only when nothing stays unknown; otherwise `unknown`, with why. */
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

// Preserve the long-standing operation-types import surface while the transport constant itself
// lives below the generated-contract boundary (host-typegen must not import its own output).
export {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_ORIGIN_HEADER,
  HOST_RPC_SDK_SESSION_HEADER,
} from "./contracts/session-contracts.ts";

const hostSessionScopeSchema = Schema.Struct({
  session: Schema.optional(
    Schema.Union([
      Schema.Struct({ id: Schema.String }),
      Schema.Struct({ pid: Schema.Number }),
      Schema.Struct({
        session: Schema.String,
        processIncarnation: Schema.Struct({ pid: Schema.Number, startedAt: Schema.Number }),
      }),
    ]),
  ),
  // Private exact attachment, never selector text. A document is named by its key alone; the
  // session is the one roster row that holds the key (ADR 0060).
  bridgeSessionId: Schema.optional(Schema.String),
  documentKey: Schema.optional(Schema.NonEmptyString),
  documentFence: Schema.optional(
    Schema.Struct({
      incarnationId: Schema.NonEmptyString,
      openId: Schema.NonEmptyString,
      keyEpoch: Schema.Int,
    }),
  ),
});

export type HostSessionScope = Schema.Schema.Type<typeof hostSessionScopeSchema>;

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

// --- Pointers (ADR 0030 rule 10; host-contracts/agent pointers.ts): per-thread, kept until dismissed ---
/** A SubjectRef code, or a route place in its attention codec text. */
const pointerTargetSchema = Schema.Union([
  Schema.String,
  Schema.Record(Schema.String, Schema.String),
]);
const pointerSchema = Schema.Struct({
  id: Schema.String,
  route: Schema.String,
  target: pointerTargetSchema,
  label: Schema.String,
  at: Schema.String,
});
/** A person or a Page names the thread; Pea's own thread comes from its caller context, never its input. */
const pointersPointRequestSchema = Schema.Struct({
  thread: Schema.optional(Schema.String),
  route: Schema.String,
  target: pointerTargetSchema,
  label: Schema.String,
});
const pointersThreadRequestSchema = Schema.Struct({
  thread: Schema.optional(Schema.String),
});
const pointersDismissRequestSchema = Schema.Struct({
  thread: Schema.optional(Schema.String),
  id: Schema.String,
});
const pointersDataSchema = Schema.Struct({
  threadId: Schema.String,
  pointers: Schema.Array(pointerSchema),
});

// --- Pod members (host-local: the host owns member I/O so the web works offline) -------------

/** A pod member, everywhere: manifest `id` plus the member's pod-relative path. */
const podMemberSchema = Schema.Struct({ pod: Schema.String, path: Schema.String });
export type PodMember = Schema.Schema.Type<typeof podMemberSchema>;

const memberIssueSchema = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  path: Schema.String,
  severity: Schema.Literals(["error", "warning", "info"]),
  suggestion: Schema.optional(Schema.NullOr(Schema.String)),
});

/** `sourcePath` is the entrypoint identity; canonical keys live on `contributions`. */
const podEntrypointSchema = Schema.Struct({
  sourcePath: Schema.String,
  icon: Schema.optional(Schema.String),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  /** Declared, it is every door's default, and `ReadOnly` refuses a write mode (pods map, contract C1). */
  mode: Schema.optional(
    Schema.NullOr(Schema.Literals(["ReadOnly", "WriteTransaction", "NoTransaction"])),
  ),
});

/** One admitted contribution (`packages.ts`): kind follows the path; `key` is the canonical host key. */
const podContributionSchema = Schema.Struct({
  kind: Schema.Literals(["script", "page", "skill", "member", "route"]),
  path: Schema.String,
  memberPath: Schema.String,
  key: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  icon: Schema.optional(Schema.String),
});

/** The content home a pod sits in (ADR 0037): its tier and the home's folder. Absent outside the homes (the demo lane). */
const podHomeSchema = Schema.Struct({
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
      home: Schema.optional(podHomeSchema),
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
  /** Why no project home's Pods are listed, in words; absent when the target document's are. */
  projectPods: Schema.optional(Schema.String),
  /** Folders whose `pod.json` could not name a pod; they list nothing else. */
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

/**
 * One pod's frozen execution input, read once from its admitted package. The native palette reads
 * this before it dispatches into Revit; the host never calls back into Revit to answer it.
 */
const podCaptureRequestSchema = Schema.Struct({ pod: Schema.String });
const podCaptureResponseSchema = Schema.Struct({
  id: Schema.String,
  folder: Schema.String,
  directory: Schema.String,
  entrypoints: Schema.Array(podEntrypointSchema),
  contributions: Schema.Array(podContributionSchema),
  sourceBundle: Schema.Struct({
    files: Schema.Array(Schema.Struct({ path: Schema.String, bytesBase64: Schema.String })),
  }),
  memberBundle: Schema.Struct({
    files: Schema.Array(Schema.Struct({ path: Schema.String, bytesBase64: Schema.String })),
  }),
});

const podPromoteRequestSchema = Schema.Struct({
  /** The scratch Page folder under Pages/. */
  page: Schema.String,
  /** The new pod's manifest id. */
  id: Schema.String,
  name: Schema.optional(Schema.String),
});
const podPromoteResponseSchema = Schema.Struct({
  id: Schema.String,
  folder: Schema.String,
  directory: Schema.String,
  /** The promoted Page's canonical key, `page:@<id>/pages/<page>`. */
  key: Schema.String,
});

/** Runs of one pod, optionally narrowed to the member a route has open. */
const podRunsRequestSchema = Schema.Struct({
  pod: Schema.String,
  path: Schema.optional(Schema.NullOr(Schema.String)),
});

/** The C# `PodRunOrigin`: a saved member's bytes, a supplied draft, or operation input with no member. */
/** The C# `PodRunOutcome`; Cancelled is its own answer, never a rollback claim. */
const podRunOutcomeSchema = Schema.Literals(["Succeeded", "Failed", "Cancelled"]);

/**
 * What `PodRuns.WriteReceipt` writes into `output/<runId>/receipt.json`. `memberSha256` names saved
 * bytes, so only a SavedMember run carries it. `podId` is null when a supplied draft was not filed
 * in a pod. `origin` is null when the writer recorded none. The member fields name what the run
 * consumed, so an Operation run (it consumed no member) has none.
 */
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
    origin: Schema.NullOr(Schema.Literals(["SavedMember", "SuppliedDraft"])),
    memberPath: Schema.NullOr(Schema.String),
    memberSha256: Schema.NullOr(Schema.String),
  }),
]);

/**
 * What a run consumed, from its `input.json`: a pod composition (saved member or supplied draft), a pod
 * script bundle, or operation input with no member. The consumed bytes stay in the run folder.
 */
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
      /** Null exactly when the run folder holds no readable receipt; `error` says why. */
      receipt: Schema.NullOr(podReceiptSchema),
      /** Absent when the run holds no readable `input.json`. */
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
  home: Schema.optional(podHomeSchema),
  /** When the file was last written, from the file itself (ISO instant). It names no writer. */
  modifiedAt: Schema.optional(Schema.String),
});

/** Create only: refuses an existing path. */
const podMemberWriteRequestSchema = Schema.Struct({
  pod: Schema.String,
  path: Schema.String,
  content: Schema.String,
});
export type PodMemberWriteRequest = Schema.Schema.Type<typeof podMemberWriteRequestSchema>;

/** Overwrite only the exact bytes the editor read. */
const podMemberSaveRequestSchema = Schema.Struct({
  pod: Schema.String,
  path: Schema.String,
  content: Schema.String,
  expectedSha256: Schema.String,
});
export type PodMemberSaveRequest = Schema.Schema.Type<typeof podMemberSaveRequestSchema>;

const podMemberWrittenSchema = Schema.Struct({
  pod: Schema.String,
  path: Schema.String,
  sha256: Schema.String,
});
export type PodMemberWritten = Schema.Schema.Type<typeof podMemberWrittenSchema>;

const podMemberComposeRequestSchema = Schema.Struct({
  /** Real pod context for a saved member or @local composition; drafts may omit it. */
  pod: Schema.optional(Schema.String),
  path: Schema.String,
  /** The unsaved draft; absent composes the saved bytes. */
  content: Schema.optional(Schema.NullOr(Schema.String)),
  /** A schema the editor already holds; lets structural validation run with no session. */
  schemaJson: Schema.optional(Schema.String),
});

export const podMemberComposeResponseSchema = Schema.Struct({
  sha256: Schema.String,
  schemaUrl: Schema.NullOr(Schema.String),
  /** The schema the host validated against, so the editor can render its form. */
  schemaJson: Schema.NullOr(Schema.String),
  composed: Schema.NullOr(Schema.String),
  source: Schema.Struct({
    id: Schema.NullOr(Schema.String),
    path: Schema.String,
    sha256: Schema.String,
    bytesBase64: Schema.String,
    origin: Schema.Literals(["SavedMember", "SuppliedDraft"]),
  }),
  diagnostics: Schema.Array(memberIssueSchema),
  dependencies: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      path: Schema.String,
      sha256: Schema.String,
      bytesBase64: Schema.String,
    }),
  ),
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
      // Observation time of the active-document facts — an observation, never computed staleness.
      activeDocumentObservedAtUnixMs: Schema.optional(Schema.NullOr(Schema.Number)),
      // Observed facts reported at registration: the SDK's lane (dev | installed — payload SOURCE
      // only), the pe-revit session id when this payload was launched by pe-revit, and the LOADED
      // payload's build stamp. The host never computes staleness from these — the SDK owns
      // desired-state/freshness. `custody` is the broker's disclosure of the SDK's own word:
      // `controlled` (pe-revit holds a receipt) or `observed` (it does not). Disclosure, not a gate.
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
      // The BROKER's id: hash(pid + processStartUtc). Not the pe-revit session id.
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
  // The host's release version ('dev' on a checkout; 'unknown' when the installed manifest is unreadable). Lets a browser or a person see which host answered.
  version: Schema.String,
  sourceRoot: Schema.optional(Schema.NullOr(Schema.String)),
  installedRoot: Schema.optional(Schema.NullOr(Schema.String)),
  world: Schema.Struct({
    id: Schema.String,
    root: Schema.String,
    storage: Schema.Struct({ kind: Schema.Literals(["local-unversioned"]) }),
    isolation: Schema.Literals(["none"]),
  }),
  // The content homes this host reads, in list order, with how each was found (ADR 0037 rule 2).
  homes: Schema.optional(
    Schema.Array(
      Schema.Struct({
        tier: Schema.Literals(["user", "project", "firm"]),
        path: Schema.String,
        found: Schema.Literals(["documents", "override", "config", "pointer", "default"]),
      }),
    ),
  ),
  // Null with a firm home. Otherwise where the host looked.
  firmHomeNotice: Schema.optional(Schema.NullOr(Schema.String)),
});

// The operator's map (ADR 0003 glance tier, host-side): host identity + every
// connected session in one snapshot, replacing the host.status + bridge.sessions.list
// client-side join. observedAtUtc is host clock — topology is a transport fact.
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
  // Observed session metadata (custody/lane/sdkSessionId/buildStamp) — facts as reported, never
  // staleness.
  buildStamp: Schema.optional(Schema.NullOr(Schema.String)),
  custody: Schema.optional(Schema.NullOr(Schema.String)),
  lane: Schema.optional(Schema.NullOr(Schema.String)),
  openDocumentCount: Schema.Number,
  processId: Schema.optional(Schema.NullOr(Schema.Number)),
  revitVersion: Schema.optional(Schema.NullOr(Schema.String)),
  runtimeAssemblies: Schema.Array(hostRuntimeAssemblyDataSchema),
  runtimeFramework: Schema.optional(Schema.NullOr(Schema.String)),
  sdkSessionId: Schema.optional(Schema.NullOr(Schema.String)),
  // The BROKER's id: hash(pid + processStartUtc). Not the pe-revit session id.
  sessionId: Schema.optional(Schema.NullOr(Schema.String)),
  workbenchResources: hostWorkbenchResourcesDataSchema,
});

/** Homes MAP slice 6b: one tier's `Settings/<owner>.json` as read. host-contracts/agent's `settingTierSchema` is the same shape for the read graph. */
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
  projectHome: Schema.Literals(["no-project", "needs-folder", "ready"]),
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
  /** Null removes the value from this tier, so the next tier serves it. */
  value: Schema.Unknown,
});
const settingWriteHome = Schema.Struct({
  owner: Schema.String,
  tier: settingTier,
  /** The tier's `sha256` as read; null when the home holds no file yet. */
  expectedSha256: Schema.NullOr(Schema.String),
  /** Required for Project toolbar writes, from the same read as expectedSha256. */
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
  /** The receipt: the hash of the bytes this write replaced, kept in this machine's blob store. */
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
  readonly principal?: readonly ("human" | "pea" | "page")[];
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

/** Local wire schemas and discovery are authored together. Products add their own rows. */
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
    principal: ["human", "pea"],
    displayName: "Build placement",
    description:
      "Solve a duct draft with intentJson, convert it on the live level, or Keep a manual conversion. Manual conversion stays replaceable until Keep. Automatic conversion keeps on success. Pin expectedGeneration and expectedTerminalIds to recheck the draft. Optionally name an alternative revision and confirmed rehearsalRunId to compare the real build. Returns a separate build receipt. Synchronization is a separate action.",
    searchTerms: ["placement", "duct", "convert", "keep", "draft", "build"],
  },
  "pointers.point": {
    request: pointersPointRequestSchema,
    response: pointersDataSchema,
    // Pointing writes thread meta through the action door, never Revit or Work.
    effect: "SessionWrite",
    principal: ["pea", "page"],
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
    principal: ["human", "pea", "page"],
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
    principal: ["human", "pea", "page"],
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
    principal: ["human", "pea", "page"],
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
      "Move a scratch Page (Pages/<page>/ in the content home) into a new pod <id> as pages/<page>/, byte for byte, so it can be given scripts and shared. The HTML is never rewritten; the scratch Page is removed once the pod holds it; its binding and event log do not travel. Returns the promoted Page's key.",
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
  "aps.auth.status": {
    request: apsTokenRequestSchema,
    response: apsPersistedTokenStatusSchema,
    displayName: "APS Auth Status",
    description:
      "Autodesk Platform Services persisted-token status for the requested scope profile.",
    visibility: "EscalationVisible",
    requestTypeName: "ApsTokenRequest",
    responseTypeName: "ApsPersistedTokenStatus",
    searchTerms: ["aps", "autodesk", "auth", "token", "status", "credentials"],
  },
  "aps.auth.login": {
    request: apsTokenRequestSchema,
    response: apsPersistedTokenStatusSchema,
    effect: "SessionWrite",
    principal: ["human", "page"],
    displayName: "APS Auth Login",
    description: "Begin an Autodesk Platform Services auth flow and persist the resulting token.",
    visibility: "EscalationVisible",
    costTier: "Bounded",
    requestTypeName: "ApsTokenRequest",
    responseTypeName: "ApsPersistedTokenStatus",
    searchTerms: ["aps", "autodesk", "auth", "login", "sign in", "oauth"],
  },
  "aps.auth.logout": {
    request: Schema.Struct({}),
    requestTypeName: "NoRequest",
    response: apsLogoutResultSchema,
    effect: "SessionWrite",
    principal: ["human", "page"],
    displayName: "APS Auth Logout",
    description: "Clear the persisted Autodesk Platform Services token.",
    visibility: "EscalationVisible",
    responseTypeName: "ApsLogoutResult",
    searchTerms: ["aps", "autodesk", "auth", "logout", "sign out"],
  },
  "aps.auth.token": {
    request: apsTokenRequestSchema,
    response: apsTokenResultSchema,
    displayName: "APS Access Token",
    description:
      "Fetch a valid Autodesk Platform Services access token for the requested scope profile.",
    visibility: "EscalationVisible",
    costTier: "Bounded",
    requestTypeName: "ApsTokenRequest",
    responseTypeName: "ApsTokenResult",
    searchTerms: ["aps", "autodesk", "token", "access token", "scope"],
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
      "Answer any Space question (route, clearance, containment, corridor, census, slice, probe, sweep, scene) through the one spatial engine over retained evidence, with Revit open or closed. Select an unbuilt design with alternative { id, revision } alone or with its documentKey. This computes a proposed answer from the base point and that revision’s space-proposals Work, never acquiring or saving it. Add alternative.rehearsal (a run id from rehearsal.run) to read instead the region Revit captured inside that confirmed rehearsal of the same alternative revision, labelled origin rehearsed with the run; every element the rehearsal created is named trial:<run>:<uniqueId> or trial:<run>:#<elementId> (never a real id; real writes refuse it), a scene of a rehearsal is refused (rehearsal.scene-unavailable: ask for sections), another alternative or revision, or a run that is not confirmed, is refused by name, and a question outside the captured region is an outside-reach gap. Omit basis and History headers. To exclude proposed geometry such as a pipe from its own clearance sweep, supply edit IDs in question.proposalExclusions (except for route and scene). Only explicit intent analysis can name a later observation of the same model state. For observed reality select by observationId (one exact capture), observationIds (the exact set from picture provenance, without an alternative), or basis (exact opening and revision), inside the input. A documentKey alone asks live. Multiple copies require an exact session or opening, otherwise the result is an ambiguous-opening gap. A selected opening that no longer matches returns stale-opening. With one matching opening the host binds its exact opening and revision, consults every unsuperseded capture of the newest model state at that basis together (or asks the engine with zero evidence when none exists yet), and on an outside-reach gap acquires the requested bounds or placed focus through bounded revit.detail.space-scene slices (Expensive). Conflicting chunk digests prompt one fresh live read superseding the conflicting captures; with it closed, or from a Page, a document alone selects nothing. Under a History point a question the document asked before that point returns its saved answer unchanged (selection intent saved); any other question is a new answer over the point's own evidence, labelled analysis with the observations and rules it used; intent saved returns only that recorded answer or refuses; only intent analysis may name a later observation, and only one of the point's own model state (the same sources at the same revisions), and nothing is acquired while a point is held. Returns kind, the observation's date, basis, rules, sources and selection with liveSession null, and either the answer or a named gap (missing-observation, point-without-basis, other-document, other-basis, outside-point, incompatible-evidence, superseded-observation, missing-chunk, corrupt-chunk, outside-reach, omitted, unloaded-source, incompatible-revision, proposal-unresolved, unsupported-question). A scene answer is a host-published projection: fetch its artifact by digest.",

    // A live ask may acquire through revit.detail.space-scene; a dated one is Bounded.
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
      "Compare the physical inventories two synchronize attempts retained, by occurrence ID (the Timeline's sync rows), with Revit open or closed. Returns elements that arrived, departed, moved or changed version by unique ID. Equal content means equal observed inventory, never the same version or a parent. A sync that retained no capture, or whose bytes are missing, is a dated gap; two captures of different scopes refuse. Never asks Revit.",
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
      "Given two sync occurrence IDs (before, after: the Timeline's sync rows, possibly from two locals of one central) and the document whose alternatives to check, compare the two retained captures by element uniqueId and report which alternatives the arrived, departed, moved or changed elements reach, and why: a proposal that edits the element, a kept crossing pin whose subject or recorded obstruction it is, or a clearance sweep of the pin's path or a proposed run, replayed offline through Pe.Space over the observed Space capture at the later sync's own whole basis (or an observationId of exactly that basis; a capture of another revision or document is observationGap, a rehearsal refuses), that the element now blocks or, only on a conclusive full-clear, no longer blocks. evaluationScope observed-post-sync-path: each pin path and proposed round run is swept alone; moves, removals, replacements, boxes and rectangular runs are not applied and are listed in unknowns. Each finding names the uniqueId, elementId, change, alternative, edit or pin and the verdict and clearance. The document must be the later sync's or a local of the same central (selection.document-mismatch, 409). A sync with no retained capture is a dated gap; unreadable proposals or pins, incomplete sweeps (sampled-gap, unknown, a capped witness list) and caller-measured pins are unknowns, and no alternative is called unaffected while any remains. Never asks Revit.",
    costTier: "Bounded",
    requestTypeName: "SyncImpactRequest",
    responseTypeName: "SyncImpactResult",
    searchTerms: ["sync", "impact", "obstacle", "alternative", "proposal", "blocked", "route"],
  },
  // J10. One owner (`compareDecisions`, `@pe/host-core/selection`) answers web and Pea alike.
  "decision.compare": {
    request: decisionCompareRequestSchema,
    response: decisionCompareResultSchema,
    displayName: "Compare Two Design Sides",
    description:
      "Compare two sides of one document by actual values: each side is exactly one selection, a History point { kind: point, pointId }, an alternative { kind: alternative, alternativeId, revision? (latest when omitted) } or today { kind: live, document? }. Each side returns its actual Work documents (key, revision, sha256, doc), its kept crossing pins with the host-derived verdict, clearance and obstructions plus any unreadable evidence (a point holds only pins committed before its seal), an alternative's kept schedule readings (verified, missing or corrupt) and rehearsals (state, reason, systems, method, restoration), and, when question (a space.query question) is given, that question answered offline on the side: a point over its own sealed evidence, an alternative over its base point plus its space-proposals (origin proposed; Revit's rehearsal is rehearsalStanding), live over the uniquely matching open copy or a dated last capture when closed. Multiple copies without a unique target give an ambiguous-opening gap (never acquiring; its basisId names exactly the captures that answered). diff.workChanges lists added, removed and changed paths per Work with both values; diff.measurementChanges compares pin verdicts, rehearsal standing and the spatial answer of any kind (status, gap and the whole answer without timings). A side never reads another side's state; a point, alternative or live side of another document refuses selection.document-mismatch (409) before anything is read. Never acquires geometry or changes the model: a live side makes one lightweight space-status read of the open copy's sources (its links, placements and revisions) to decide which captures stand for it now, and gaps when Revit cannot report them.",
    costTier: "Bounded",
    requestTypeName: "DecisionCompareRequest",
    responseTypeName: "DecisionCompareResult",
    searchTerms: ["compare", "decision", "alternative", "history", "point", "live", "options"],
  },
  // The host's own operation (`local/rehearsal-dispatch.ts`) over native `rehearsal.native-run`: it
  // binds, keeps and re-spells the run, so its public answer is `RehearsalAnswer`, not the native
  // wire outcome. The row is the native row with that answer (generated: scripts/host-answers.ts).
  "rehearsal.run": (({ key: _key, ...row }) => ({
    ...row,
    request: Schema.declare(
      (u: unknown): u is HostOps[(typeof hostAnswerNatives)["rehearsal.run"]]["request"] =>
        typeof u === "object" && u !== null && !Array.isArray(u),
    ),
    // The published schema is the contract; this guard only types the row (the dispatch decodes
    // the request against it and builds the answer from a decoded outcome).
    response: Schema.declare(
      (u: unknown): u is RehearsalAnswer =>
        typeof u === "object" && u !== null && "run" in u && "createdUniqueIds" in u,
    ),
    principal: ["human", "pea"] as const,
  }))(hostAnswerRows["rehearsal.run"]),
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

/**
 * The native operations a host operation owns (scripts/host-answers.ts): only that operation's
 * dispatch names one. Discovery drops them, and `/call`, `/pe/do` and native read handles refuse them.
 */
export type HostOwnedNativeKey = (typeof hostAnswerNatives)[keyof typeof hostAnswerNatives];
const hostOwnedNatives: ReadonlySet<string> = new Set(Object.values(hostAnswerNatives));
export const isHostOwnedNative = (key: string): key is HostOwnedNativeKey =>
  hostOwnedNatives.has(key);
/** The refusal every public door gives a host-owned native key, naming the operation to call. */
export const hostOwnedNativeMessage = (key: HostOwnedNativeKey) =>
  `'${key}' is the native implementation of ${
    Object.entries(hostAnswerNatives).find(([, native]) => native === key)![0]
  }; call that operation instead.`;

/** GET /ops lists these beside native operations, without needing a Revit session. */
export const builtinLocalCatalog: readonly HostLocalCatalogEntry[] = (
  Object.keys(builtinLocalSchemas) as TsOnlyOperationKey[]
).map((key) => {
  const {
    request: _request,
    response: _response,
    ...metadata
  }: BuiltinOperation = builtinLocalSchemas[key];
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
    ...metadata,
  };
});

/**
 * The platform's own local operations. A product's keys are declared by the generated operations
 * table, which spreads each product's schemas beside these; this package names no product.
 */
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

/**
 * Strict key space for the typed client surface: only keys the checked-in
 * typegen output (or the hand-authored TS-only map) knows about. Regenerate
 * before calling a newly registered operation; there is no untyped bypass.
 */
export type OpKey = AnyOperationKey;

export type OpResponseOf<K extends AnyOperationKey> = HostOpResponse<K>;

/**
 * Trailing args for a typed op call: the request stays optional only when the
 * op's request type has no required members ({} satisfies it) — an op with
 * required inputs cannot be called without a request object.
 */
export type OpCallArgs<K extends AnyOperationKey, Options> =
  {} extends OpRequestOf<K>
    ? [request?: OpRequestOf<K>, options?: Options]
    : [request: OpRequestOf<K>, options?: Options];

// A host-local op is dispatched by the host even when a bridge op shares its key.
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

const hostProblemDetailsSchema = Schema.Record(Schema.String, Schema.Unknown);

type HostProblemDetails = Schema.Schema.Type<typeof hostProblemDetailsSchema>;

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
