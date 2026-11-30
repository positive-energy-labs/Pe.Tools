import { Effect, Schema } from "effect";

export const SessionRef = Schema.NonEmptyString.pipe(Schema.brand("SessionRef"));
export type SessionRef = typeof SessionRef.Type;
export const MessageRef = Schema.NonEmptyString.pipe(Schema.brand("MessageRef"));
export const ItemRef = Schema.NonEmptyString.pipe(Schema.brand("ItemRef"));
export const CallRef = Schema.NonEmptyString.pipe(Schema.brand("CallRef"));
export const QueuedRef = Schema.NonEmptyString.pipe(Schema.brand("QueuedRef"));
export const AssetRef = Schema.NonEmptyString.pipe(Schema.brand("AssetRef"));

export const RunRef = Schema.Struct({ thread: SessionRef, turn: Schema.NonEmptyString });
export type RunRef = typeof RunRef.Type;
export const RunPhase = Schema.Literals([
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
export type RunPhase = typeof RunPhase.Type;
export const isActiveRun = (phase: string) =>
  phase === "starting" || phase === "running" || phase === "waiting";
const Phase = Schema.Union([RunPhase, Schema.Literal("idle")]);
const optional = Schema.optionalKey;
const DateTime = Schema.DateTimeUtcFromString;

// Composer snapshots retain their public shape. A target here carries no write authority.
const promptTarget = Schema.Struct({
  request: Schema.Struct({ kind: Schema.Literal("document"), key: Schema.NonEmptyString }),
  label: optional(Schema.String),
});
const mention = Schema.Struct({
  key: Schema.NonEmptyString,
  kind: Schema.Literals([
    "op",
    "route-doc",
    "route-command",
    "script",
    "page",
    "skill",
    "member",
    "document",
    "recent",
  ]),
  title: Schema.String,
  facts: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
  ),
  takenAt: Schema.String,
});
export const PeContext = Schema.Struct({
  targets: optional(Schema.Array(promptTarget)),
  mentions: optional(Schema.Array(mention)),
  workLinks: optional(Schema.Array(Schema.String)),
  skill: optional(Schema.NonEmptyString),
});
export type PeContext = typeof PeContext.Type;

const SessionKind = Schema.Literals(["thread", "fork", "delegated", "subagent"]);

export const SessionRow = Schema.Struct({
  ref: SessionRef,
  title: Schema.String,
  root: SessionRef,
  parent: optional(SessionRef),
  kind: SessionKind,
  phase: Phase,
  updatedAt: DateTime,
  archived: Schema.Boolean,
  pinned: Schema.Boolean,
  shelf: Schema.Literals(["active", "snoozed", "settled"]),
  snoozedUntil: optional(DateTime),
  autoSettle: Schema.Boolean,
  archiveBlocked: optional(Schema.Boolean),
  regeneratingTitle: optional(Schema.Boolean),
});
export type SessionRow = typeof SessionRow.Type;

const itemBase = { ref: ItemRef, run: RunRef };
const streamingItem = { ...itemBase, text: Schema.String, streaming: Schema.Boolean };
const ToolOutput = Schema.Json;
export const Item = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("user"),
    ref: ItemRef,
    run: optional(RunRef),
    text: Schema.String,
    attachments: Schema.Array(AssetRef),
    context: PeContext,
  }),
  Schema.Struct({ kind: Schema.Literal("assistant"), ...streamingItem }),
  Schema.Struct({ kind: Schema.Literal("reasoning"), ...streamingItem }),
  Schema.Struct({
    kind: Schema.Literal("tool"),
    ...itemBase,
    call: CallRef,
    name: Schema.String,
    title: Schema.String,
    phase: Schema.Literals(["running", "done", "failed"]),
    input: optional(Schema.Unknown),
    output: optional(ToolOutput),
  }),
  Schema.Struct({
    kind: Schema.Literal("plan"),
    ...itemBase,
    steps: Schema.Array(Schema.Struct({ text: Schema.String, done: Schema.Boolean })),
  }),
  Schema.Struct({
    kind: Schema.Literal("notice"),
    ref: ItemRef,
    run: optional(RunRef),
    text: Schema.String,
  }),
]);
export type Item = typeof Item.Type;

// Wave 2 (docs/features/agent/T3-ENGINE.md, "Wave 2 additions"). The host computes delivery so the
// browser never rebuilds admission from run, child or background phases.
export const MessageDraft = Schema.Struct({
  text: Schema.String,
  attachments: Schema.Array(AssetRef),
  context: PeContext,
});
export type MessageDraft = typeof MessageDraft.Type;
export const Delivery = Schema.Union([
  Schema.Struct({ busy: Schema.Literal(false) }),
  Schema.Struct({ busy: Schema.Literal(true), steerBlocked: Schema.Boolean, run: RunRef }),
]);
export type Delivery = typeof Delivery.Type;
export const QueueEntry = Schema.Struct({ id: QueuedRef, ...MessageDraft.fields });
export type QueueEntry = typeof QueueEntry.Type;

const ModelOptionValue = Schema.Union([Schema.NonEmptyString, Schema.Boolean]);
export const ModelOption = Schema.Struct({
  id: Schema.NonEmptyString,
  value: ModelOptionValue,
});
export const ModelChoice = Schema.Struct({
  instanceId: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  options: optional(Schema.Array(ModelOption)),
});
export type ModelChoice = typeof ModelChoice.Type;
const optionDescriptor = { id: Schema.NonEmptyString, label: Schema.String };
export const ModelTrait = Schema.Union([
  Schema.Struct({
    ...optionDescriptor,
    kind: Schema.Literal("select"),
    defaultValue: optional(Schema.NonEmptyString),
    choices: Schema.Array(Schema.Struct({ id: Schema.NonEmptyString, label: Schema.String })),
  }),
  Schema.Struct({
    ...optionDescriptor,
    kind: Schema.Literal("boolean"),
    defaultValue: optional(Schema.Boolean),
  }),
]);
export type ModelTrait = typeof ModelTrait.Type;
export const AgentModels = Schema.Struct({
  defaultModel: optional(ModelChoice),
  models: Schema.Array(
    Schema.Struct({
      instanceId: ModelChoice.fields.instanceId,
      model: ModelChoice.fields.model,
      provider: Schema.String,
      label: Schema.String,
      enabled: Schema.Boolean,
      traits: optional(Schema.Array(ModelTrait)),
    }),
  ),
});
export type AgentModels = typeof AgentModels.Type;

export const ComposerCommands = Schema.Array(
  Schema.Struct({
    kind: Schema.Literals(["command", "skill"]),
    name: Schema.NonEmptyString,
    description: optional(Schema.String),
  }),
);
export type ComposerCommands = typeof ComposerCommands.Type;

export const SessionItemsPage = Schema.Struct({
  items: Schema.Array(Item),
  olderItems: Schema.Int,
});

export const SessionView = Schema.Struct({
  ref: SessionRef,
  title: Schema.String,
  lineage: Schema.Struct({
    root: SessionRef,
    parent: optional(SessionRef),
    parentTitle: optional(Schema.String),
    kind: optional(SessionKind),
    forkedFrom: optional(Schema.Struct({ session: SessionRef, message: MessageRef })),
  }),
  model: Schema.Struct({
    provider: Schema.String,
    model: Schema.String,
    instanceId: optional(Schema.NonEmptyString),
    options: ModelChoice.fields.options,
  }),
  runs: Schema.Array(
    Schema.Struct({
      ref: RunRef,
      phase: RunPhase,
      documentKeys: optional(Schema.Array(Schema.NonEmptyString)),
      startedAt: optional(DateTime),
      endedAt: optional(DateTime),
      reason: optional(Schema.String),
    }),
  ),
  delivery: Delivery,
  queueHeld: Schema.Boolean,
  queue: Schema.Array(QueueEntry),
  items: Schema.Array(Item),
  olderItems: optional(Schema.Int),
  latestTargets: PeContext.fields.targets,
  children: Schema.Array(
    Schema.Struct({
      ref: SessionRef,
      title: Schema.String,
      phase: Phase,
      kind: Schema.Literals(["delegated", "subagent"]),
    }),
  ),
  background: Schema.Array(
    Schema.Struct({ id: Schema.String, title: Schema.String, phase: RunPhase }),
  ),
  usage: optional(Schema.Struct({ used: Schema.Number, window: optional(Schema.Number) })),
});
export type SessionView = typeof SessionView.Type;

const Refusal = Schema.Literals(["stale", "missing", "closed", "unavailable", "refused"]);
export const Outcome = <A extends Schema.Constraint>(value: A) =>
  Schema.Union([
    Schema.Struct({ ok: Schema.Literal(true), value }),
    Schema.Struct({ ok: Schema.Literal(false), refusal: Refusal, detail: Schema.String }),
  ]);
export type Outcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly refusal: typeof Refusal.Type; readonly detail: string };

export const SendInput = Schema.Struct({
  session: optional(SessionRef),
  model: optional(ModelChoice),
  draftRevision: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(AssetRef),
  context: PeContext,
  mode: Schema.Literals(["auto", "queue", "steer"]),
});
export const CancelInput = Schema.Struct({ session: SessionRef, run: optional(RunRef) });
export const ForkInput = Schema.Struct({ session: SessionRef, at: optional(MessageRef) });
export const SetModelInput = Schema.Struct({
  session: optional(SessionRef),
  ...ModelChoice.fields,
});
export const SetModelOutcome = Outcome(ModelChoice);
export const SendOutcome = Outcome(
  Schema.Struct({
    session: SessionRef,
    run: optional(RunRef),
    queued: optional(QueuedRef),
  }),
);
export const EditQueuedInput = Schema.Struct({
  session: SessionRef,
  id: QueuedRef,
  draftRevision: Schema.String,
  ...MessageDraft.fields,
});
// The destination the composer observed, from `delivery`: start when idle, steer into the steerable run.
// The host compares it with its own projection and refuses `stale` when the run has changed.
export const QueueDestination = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("start") }),
  Schema.Struct({ kind: Schema.Literal("steer"), run: RunRef }),
]);
export type QueueDestination = typeof QueueDestination.Type;
export const PromoteQueuedInput = Schema.Struct({
  session: SessionRef,
  id: QueuedRef,
  to: QueueDestination,
});
export const QueueOutcome = Outcome(Schema.Null);

export const RosterAct = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("pin") }),
  Schema.Struct({ kind: Schema.Literal("unpin") }),
  Schema.Struct({ kind: Schema.Literal("settle") }),
  Schema.Struct({ kind: Schema.Literal("unsettle") }),
  Schema.Struct({ kind: Schema.Literal("snooze"), until: DateTime }),
  Schema.Struct({ kind: Schema.Literal("unsnooze") }),
  Schema.Struct({
    kind: Schema.Literal("rename"),
    title: Schema.Trimmed.check(Schema.isMinLength(1)),
  }),
  Schema.Struct({ kind: Schema.Literal("regenerateTitle") }),
  Schema.Struct({ kind: Schema.Literal("autoSettle"), enabled: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("archive") }),
  Schema.Struct({ kind: Schema.Literal("restore") }),
]);
export type RosterAct = typeof RosterAct.Type;
export const OrganizeInput = Schema.Struct({ session: SessionRef, act: RosterAct });
export const OrganizeOutcome = Outcome(Schema.Null);
export const StageAssetInput = Schema.Struct({
  name: Schema.NonEmptyString,
  mimeType: Schema.NonEmptyString,
  bytes: Schema.Uint8Array,
});
export const StageAssetOutcome = Outcome(AssetRef);
export const CancelOutcome = Outcome(Schema.Struct({ stopped: Schema.Array(RunRef) }));
export const ForkOutcome = Outcome(Schema.Struct({ session: SessionRef }));

export const AgentSessionReading = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("agent-sessions") }),
  Schema.Struct({ kind: Schema.Literal("agent-session"), session: SessionRef }),
  Schema.Struct({ kind: Schema.Literal("agent-models") }),
  Schema.Struct({
    kind: Schema.Literal("agent-composer-commands"),
    instanceId: Schema.NonEmptyString,
  }),
]);
export const SessionItemUpdate = Schema.Struct({
  kind: Schema.Literal("item"),
  ordinal: Schema.Int,
  item: Item,
});

export interface AgentHandle {
  send(input: typeof SendInput.Type): Effect.Effect<typeof SendOutcome.Type>;
  cancel(input: typeof CancelInput.Type): Effect.Effect<typeof CancelOutcome.Type>;
  fork(input: typeof ForkInput.Type): Effect.Effect<typeof ForkOutcome.Type>;
  setModel(input: typeof SetModelInput.Type): Effect.Effect<typeof SetModelOutcome.Type>;
  organize(input: typeof OrganizeInput.Type): Effect.Effect<typeof OrganizeOutcome.Type>;
  editQueued(input: typeof EditQueuedInput.Type): Effect.Effect<typeof QueueOutcome.Type>;
  /** Steer the entry into the active run, or start it when the session is idle. */
  promoteQueued(input: typeof PromoteQueuedInput.Type): Effect.Effect<typeof QueueOutcome.Type>;
}

/** Pe-owned attachment staging, separate from agent acts. */
export interface AssetPort {
  stage(input: typeof StageAssetInput.Type): Effect.Effect<typeof StageAssetOutcome.Type>;
}
