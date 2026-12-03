import { Effect, Schema } from "effect";
import { capabilityKindSchema } from "./capability.ts";
import { GatewayDisplay } from "./gateway.ts";

export const SessionRef = Schema.NonEmptyString.pipe(Schema.brand("SessionRef"));
export type SessionRef = typeof SessionRef.Type;
export const MessageRef = Schema.NonEmptyString.pipe(Schema.brand("MessageRef"));
export const ItemRef = Schema.NonEmptyString.pipe(Schema.brand("ItemRef"));
export const CallRef = Schema.NonEmptyString.pipe(Schema.brand("CallRef"));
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

const mention = Schema.Struct({
  key: Schema.NonEmptyString,
  kind: Schema.Literals(capabilityKindSchema.options),
  title: Schema.String,
  facts: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
  ),
  takenAt: Schema.String,
});
export const PeContext = Schema.Struct({
  viewer: optional(
    Schema.Struct({
      path: Schema.String.check(Schema.isMaxLength(1024)),
      documentKey: optional(Schema.NonEmptyString.check(Schema.isMaxLength(4096))),
      title: optional(Schema.String.check(Schema.isMaxLength(300))),
    }),
  ),
  mentions: optional(Schema.Array(mention)),
  workLinks: optional(Schema.Array(Schema.String)),
  skill: optional(Schema.NonEmptyString),
});
export type PeContext = typeof PeContext.Type;

/** The name Pe's own tool server is registered under in every engine; its calls alone get Pe's cards. */
export const PE_TOOL_SERVER = "pea";

const SessionKind = Schema.Literals(["thread", "fork", "delegated", "subagent"]);
export const LaneEngine = Schema.Literals(["codex", "claude"]);

export const SessionRow = Schema.Struct({
  ref: SessionRef,
  title: Schema.String,
  root: SessionRef,
  parent: optional(SessionRef),
  kind: SessionKind,
  phase: Phase,
  updatedAt: DateTime,
  /** The engine that runs the chat; absent when its setup is unknown to this host. */
  engine: optional(LaneEngine),
  archived: Schema.Boolean,
  pinned: Schema.Boolean,
  shelf: Schema.Literals(["active", "snoozed", "settled"]),
  snoozedUntil: optional(DateTime),
  autoSettle: Schema.Boolean,
  archiveBlocked: optional(Schema.Boolean),
});
export type SessionRow = typeof SessionRow.Type;

const itemBase = { ref: ItemRef, run: RunRef };
const streamingItem = { ...itemBase, text: Schema.String, streaming: Schema.Boolean };
const ToolOutput = Schema.Json;
/**
 * How a Page publication stands, as the host's action journal recorded it: the card's only
 * authority, and only about this one publication. `refused` and `stopped` ended before anything
 * was written; `conflict` was refused at the save, for the `reason` the journal recorded (`changed`:
 * the Page's file changed since it was read; `claimed`: more than one place claims its name;
 * `other`: a reason the journal does not name); `failed` is a save the journal saw fail;
 * `uncertain` is a write the journal cannot confirm either way; `unconfirmed` is a publish still
 * open when its turn ended.
 */
export const PageOutcome = Schema.Union([
  Schema.Struct({ state: Schema.Literal("publishing") }),
  Schema.Struct({
    state: Schema.Literal("published"),
    capture: Schema.Struct({
      sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
      width: Schema.Number,
      height: Schema.Number,
    }),
  }),
  Schema.Struct({
    state: Schema.Literal("refused"),
    phase: optional(Schema.Literals(["check", "capture"])),
    detail: Schema.String,
  }),
  Schema.Struct({
    state: Schema.Literal("conflict"),
    reason: Schema.Literals(["changed", "claimed", "other"]),
    detail: Schema.String,
  }),
  Schema.Struct({ state: Schema.Literal("failed"), detail: Schema.String }),
  Schema.Struct({ state: Schema.Literal("stopped") }),
  Schema.Struct({ state: Schema.Literal("uncertain"), detail: Schema.String }),
  Schema.Struct({ state: Schema.Literal("unconfirmed") }),
]);
export type PageOutcome = typeof PageOutcome.Type;
/** One Page publication: its journal row, the Page it named, and its outcome. */
export const PageCard = Schema.Struct({
  id: Schema.NonEmptyString,
  slug: Schema.NonEmptyString,
  title: Schema.String,
  outcome: PageOutcome,
});
export type PageCard = typeof PageCard.Type;
/**
 * What the host says about the Page publication a tool call made: its card; that the action
 * journal could not be read just now; or that more than one journal row claims the call, so no
 * card can be vouched for. A run cannot claim another run's call; inside a run, Pea's own shell can
 * present any call id, so a contested id shows no card at all.
 */
export const PageRecord = Schema.Union([
  PageCard,
  Schema.Struct({ unreadable: Schema.Literal(true) }),
  Schema.Struct({ ambiguous: Schema.Literal(true) }),
]);
export type PageRecord = typeof PageRecord.Type;

export const PICTURE_MAX_BYTES = 256 * 1024;
export const PICTURE_MIN_HEIGHT = 80;
export const PICTURE_MAX_HEIGHT = 2000;
export const Picture = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    html: Schema.NonEmptyString.check(Schema.isMaxLength(PICTURE_MAX_BYTES)),
    height: Schema.Number.check(
      Schema.isInt(),
      Schema.isBetween({
        minimum: PICTURE_MIN_HEIGHT,
        maximum: PICTURE_MAX_HEIGHT,
      }),
    ),
  }),
  Schema.Struct({ status: Schema.Literals(["unavailable", "too-large"]) }),
]);
export type Picture = typeof Picture.Type;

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
    kind: Schema.Literal("picture"),
    ...itemBase,
    title: Schema.String.check(Schema.isMaxLength(120)),
    picture: Picture,
  }),
  Schema.Struct({
    kind: Schema.Literal("tool"),
    ...itemBase,
    call: CallRef,
    /** The server that offered the tool (`pea` is Pe's own); absent for the engine's own kinds. */
    server: optional(Schema.String),
    /** The tool's own name. Code compares it only together with `server`. */
    name: Schema.String,
    /** What a person reads for the call. The host's tool projection is its one source. */
    label: Schema.String,
    title: Schema.String,
    phase: Schema.Literals(["running", "done", "failed"]),
    input: optional(Schema.Unknown),
    output: optional(ToolOutput),
    /**
     * The engine's own id for this call (Claude's tool use, Codex's call id), as T3 reports it.
     * A Page publication's journal row records the same id, and only an exact match joins them.
     */
    engineCallId: optional(Schema.NonEmptyString),
    /** The Page publication this call made, as the host's action journal holds it now. */
    page: optional(PageRecord),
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
  Schema.Struct({ busy: Schema.Literal(true), run: RunRef, attempt: optional(Schema.String) }),
]);
export type Delivery = typeof Delivery.Type;

const ModelOptionValue = Schema.Union([Schema.NonEmptyString, Schema.Boolean]);
export const ModelOption = Schema.Struct({
  id: Schema.NonEmptyString,
  value: ModelOptionValue,
});
export const LaneId = Schema.NonEmptyString.pipe(Schema.brand("LaneId"));
export type LaneId = typeof LaneId.Type;
export const LaneChoice = Schema.Struct({
  lane: LaneId,
  model: Schema.NonEmptyString,
  options: optional(Schema.Array(ModelOption)),
});
export type LaneChoice = typeof LaneChoice.Type;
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
export const Model = Schema.Struct({
  model: Schema.NonEmptyString,
  label: Schema.String,
  traits: optional(Schema.Array(ModelTrait)),
});
export type Model = typeof Model.Type;
export const LaneAct = Schema.Literals([
  "install",
  "sign-in",
  "add-key",
  "fix-gateway",
  "check-again",
]);
export type LaneAct = typeof LaneAct.Type;
export const LaneNeed = Schema.Literals([
  "not-installed",
  "not-signed-in",
  "sign-in-refused",
  "subscription-unconfirmed",
  "key-missing",
  "saved-secret-unreadable",
  "saved-key-unreadable",
  "firm-key-unreadable",
  "key-refused",
  "out-of-credit",
  "quota-exhausted",
  "gateway-unreachable",
  "gateway-no-model",
  "did-not-start",
  "could-not-check",
  "unavailable",
]);
export type LaneNeed = typeof LaneNeed.Type;
export const LaneIdentity = Schema.Struct({
  id: LaneId,
  engine: LaneEngine,
  pays: Schema.Literals(["subscription", "personal-key", "gateway-key", "firm-key"]),
  via: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("direct") }),
    Schema.Struct({ kind: Schema.Literal("gateway"), name: GatewayDisplay }),
  ]),
});
export type LaneIdentity = typeof LaneIdentity.Type;
export const Lane = Schema.Struct({
  ...LaneIdentity.fields,
  state: Schema.Union([
    Schema.Struct({ is: Schema.Literal("ready"), models: Schema.NonEmptyArray(Model) }),
    Schema.Struct({ is: Schema.Literal("needs"), why: LaneNeed }),
    Schema.Struct({ is: Schema.Literal("checking") }),
    Schema.Struct({ is: Schema.Literal("off") }),
  ]),
});
export type Lane = typeof Lane.Type;

export function laneNeedAct(why: LaneNeed, pays: Lane["pays"]): LaneAct {
  switch (why) {
    case "not-installed":
      return "install";
    case "not-signed-in":
    case "sign-in-refused":
      return "sign-in";
    case "key-missing":
      return pays === "personal-key" ? "add-key" : "check-again";
    case "saved-secret-unreadable":
    case "saved-key-unreadable":
      return "check-again";
    case "key-refused":
      return pays === "gateway-key"
        ? "fix-gateway"
        : pays === "personal-key"
          ? "add-key"
          : "check-again";
    case "gateway-no-model":
      return "fix-gateway";
    case "subscription-unconfirmed":
    case "out-of-credit":
    case "quota-exhausted":
    case "gateway-unreachable":
    case "did-not-start":
    case "could-not-check":
    case "firm-key-unreadable":
    case "unavailable":
      return "check-again";
  }
}
export const Lanes = Schema.Struct({
  default: optional(LaneChoice),
  lanes: Schema.Array(Lane),
});
export type Lanes = typeof Lanes.Type;

/** The ready model and the part of the selection it still offers. */
export function resolveLaneChoice(lanes: readonly Lane[], choice: LaneChoice) {
  const lane = lanes.find(({ id }) => id === choice.lane);
  const model =
    lane?.state.is === "ready"
      ? lane.state.models.find((row) => row.model === choice.model)
      : undefined;
  if (!model) return undefined;
  const options = choice.options?.filter(({ id, value }) => {
    const trait = model.traits?.find((option) => option.id === id);
    return trait?.kind === "boolean"
      ? typeof value === "boolean"
      : trait?.choices.some((option) => option.id === value);
  });
  return {
    model,
    valid: options?.length === choice.options?.length,
    choice: { lane: choice.lane, model: choice.model, ...(options?.length ? { options } : {}) },
  };
}

export const SessionLane = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("live"), ...LaneIdentity.fields }),
  Schema.Struct({ kind: Schema.Literal("retired"), ...LaneIdentity.fields }),
  Schema.Struct({ kind: Schema.Literal("legacy"), id: LaneId, engine: LaneEngine }),
  Schema.Struct({ kind: Schema.Literal("unknown"), id: LaneId }),
]);
export type SessionLane = typeof SessionLane.Type;

export const sessionLaneEngine = (lane: SessionLane) =>
  lane.kind === "unknown" ? undefined : lane.engine;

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
  /** The engine environment this chat lives in, null when the host could not read it. A thread
   *  link naming an environment resolves only to this one, so none resolves while it is null. */
  environment: Schema.NullOr(Schema.NonEmptyString),
  lineage: Schema.Struct({
    root: SessionRef,
    parent: optional(SessionRef),
    parentTitle: optional(Schema.String),
    kind: optional(SessionKind),
    forkedFrom: optional(Schema.Struct({ session: SessionRef, message: MessageRef })),
  }),
  model: Schema.Struct({
    model: Schema.String,
    lane: SessionLane,
    options: LaneChoice.fields.options,
  }),
  runs: Schema.Array(
    Schema.Struct({
      ref: RunRef,
      /** The engine's number for this run in its chat; later runs have higher numbers. */
      ordinal: Schema.Int,
      phase: RunPhase,
      startedAt: optional(DateTime),
      endedAt: optional(DateTime),
      reason: optional(Schema.String),
    }),
  ),
  delivery: Delivery,
  resumeQueue: optional(Schema.Boolean),
  queued: Schema.Array(
    Schema.Struct({ ...MessageDraft.fields, run: RunRef, held: Schema.Boolean }),
  ),
  items: Schema.Array(Item),
  olderItems: optional(Schema.Int),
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

const sendFields = {
  draftRevision: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(AssetRef),
  context: PeContext,
};
const StartDelivery = Schema.Struct({ kind: Schema.Literal("send") });
export const RunningAttempt = Schema.Struct({
  run: RunRef,
  attempt: Schema.NonEmptyString,
});
export type RunningAttempt = typeof RunningAttempt.Type;
export const SendDelivery = Schema.Union([
  StartDelivery,
  Schema.Struct({ kind: Schema.Literal("queue") }),
  Schema.Struct({ kind: Schema.Literal("interrupt"), ...RunningAttempt.fields }),
]);
export type SendDelivery = typeof SendDelivery.Type;
export const SendInput = Schema.Union([
  Schema.Struct({
    ...sendFields,
    session: SessionRef,
    model: optional(Schema.Never),
    delivery: SendDelivery,
  }),
  Schema.Struct({
    ...sendFields,
    session: optional(Schema.Never),
    model: LaneChoice,
    delivery: StartDelivery,
  }),
]);
export const CancelInput = Schema.Union([
  Schema.Struct({
    session: SessionRef,
    target: optional(RunningAttempt),
    queued: optional(Schema.Never),
  }),
  Schema.Struct({ session: SessionRef, target: optional(Schema.Never), queued: RunRef }),
]);
export const ForkInput = Schema.Struct({ session: SessionRef, at: optional(MessageRef) });
export const SetModelInput = Schema.Union([
  Schema.Struct({
    session: SessionRef,
    model: LaneChoice.fields.model,
    options: LaneChoice.fields.options,
    lane: optional(Schema.Never),
  }),
  Schema.Struct({ ...LaneChoice.fields, session: optional(Schema.Never) }),
]);
export const SetModelOutcome = Outcome(LaneChoice);
export const SendOutcome = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(false),
    refusal: Schema.Literal("missing"),
    detail: Schema.String,
    missingAttachments: Schema.Array(AssetRef),
  }),
  ...Outcome(Schema.Struct({ session: SessionRef, run: optional(RunRef) })).members,
]);
export type SendOutcome = typeof SendOutcome.Type;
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
  Schema.Struct({ kind: Schema.Literal("resumeQueue") }),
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
  Schema.Struct({ kind: Schema.Literal("agent-lanes") }),
  Schema.Struct({
    kind: Schema.Literal("agent-composer-commands"),
    lane: LaneId,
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
}

/** Pe-owned attachment staging, separate from agent acts. */
export interface AssetPort {
  stage(input: typeof StageAssetInput.Type): Effect.Effect<typeof StageAssetOutcome.Type>;
}
