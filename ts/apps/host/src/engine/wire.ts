import { Schema } from "effect";
import {
  AssetRef,
  ModelOption,
  PeContext,
  RunPhase,
  SessionRef,
} from "@pe/agent-contracts/pea-session";

const id = Schema.NonEmptyString;
const nullableId = Schema.NullOr(id);
const optional = Schema.optionalKey;
const date = Schema.DateTimeUtcFromString;
const ordinal = Schema.Int;
const NativeRef = Schema.Struct({ driver: id, nativeId: nullableId });
const status = Schema.Union([RunPhase, Schema.Literal("preparing")]);
const itemStatus = Schema.Literals([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export const Attachment = Schema.Struct({
  id: AssetRef,
  type: id,
  name: id,
  mimeType: id,
  sizeBytes: Schema.Int,
});
export const ContextRecord = Schema.Struct({
  kind: Schema.Literal("pea-context"),
  version: Schema.Literal(1),
  contextId: Schema.String,
  label: Schema.String,
  payload: Schema.Struct({
    ...PeContext.fields,
    assetRefs: optional(Schema.Array(AssetRef)),
  }),
});
const context = Schema.Struct({ records: Schema.Array(Schema.Unknown) });

// The pinned sidecar expands an unknown context record only when its text contains this reference.
export const contextReference = (contextId: string) =>
  `[Pea context](t3-context://v1/pea-context/${contextId})`;

export const ModelSelection = Schema.Struct({
  instanceId: id,
  model: id,
  options: optional(Schema.Array(ModelOption)),
});
const optionBase = { id, label: Schema.String };
const OptionDescriptor = Schema.Union([
  Schema.Struct({
    ...optionBase,
    type: Schema.Literal("select"),
    currentValue: optional(id),
    options: Schema.Array(
      Schema.Struct({ id, label: Schema.String, isDefault: optional(Schema.Boolean) }),
    ),
  }),
  Schema.Struct({
    ...optionBase,
    type: Schema.Literal("boolean"),
    currentValue: optional(Schema.Boolean),
  }),
]);
export const ProviderModel = Schema.Struct({
  slug: id,
  name: id,
  capabilities: optional(
    Schema.NullOr(Schema.Struct({ optionDescriptors: optional(Schema.Array(OptionDescriptor)) })),
  ),
});
const SlashCommand = Schema.Struct({ name: id, description: optional(Schema.String) });
const Skill = Schema.Struct({
  ...SlashCommand.fields,
  shortDescription: optional(Schema.String),
  enabled: Schema.Boolean,
  userInvocable: optional(Schema.Boolean),
  userInvocationOnly: optional(Schema.Boolean),
});
export const Providers = Schema.Array(
  Schema.Struct({
    instanceId: id,
    displayName: optional(id),
    enabled: Schema.Boolean,
    availability: optional(Schema.Literals(["available", "unavailable"])),
    checkedAt: optional(Schema.String),
    installed: optional(Schema.Boolean),
    version: optional(Schema.NullOr(Schema.String)),
    installedVersion: optional(Schema.NullOr(Schema.String)),
    message: optional(Schema.String),
    auth: optional(
      Schema.Struct({
        status: Schema.String,
        type: optional(Schema.String),
        label: optional(Schema.String),
      }),
    ),
    models: Schema.Array(ProviderModel),
  }),
);
const ProviderCatalog = Schema.Struct({ providers: Providers });
export const WorkspaceProviderCatalog = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({
      ...Providers.value.fields,
      workspaceSnapshots: optional(
        Schema.Array(
          Schema.Struct({
            cwd: id,
            slashCommands: Schema.Array(SlashCommand),
            slashCommandsPending: optional(Schema.Boolean),
            skills: Schema.Array(Skill),
          }),
        ),
      ),
    }),
  ),
});
export const ConfigFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    config: Schema.Struct({
      ...ProviderCatalog.fields,
      managedPolicy: optional(Schema.Struct({ lockedSettings: Schema.Array(Schema.String) })),
    }),
  }),
  Schema.Struct({ type: Schema.Literal("providerStatuses"), payload: ProviderCatalog }),
  Schema.Struct({
    type: Schema.Literals(["keybindingsUpdated", "settingsUpdated"]),
  }),
]);
export const Thread = Schema.Struct({
  id: SessionRef,
  title: Schema.String,
  modelSelection: ModelSelection,
  updatedAt: date,
  archivedAt: Schema.NullOr(date),
  lineage: Schema.Struct({
    rootThreadId: SessionRef,
    parentThreadId: Schema.NullOr(SessionRef),
    relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
    sideChat: optional(Schema.Boolean),
  }),
  delegatedFrom: optional(Schema.Unknown),
  activeProviderThreadId: nullableId,
  forkedFrom: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("run"), threadId: SessionRef, runId: id }),
      Schema.Struct({ type: Schema.Literal("node"), nodeId: id }),
      Schema.Struct({ type: Schema.Literal("provider_thread") }),
    ]),
  ),
});
const Background = Schema.Struct({
  taskId: id,
  description: optional(Schema.String),
  command: optional(Schema.String),
});
const PendingRequest = Schema.Struct({ id, kind: id });
export const ShellThread = Schema.Struct({
  ...Thread.fields,
  status: Schema.Union([status, Schema.Literal("idle")]),
  activeRunId: nullableId,
  activityRunStatus: optional(Schema.NullOr(status)),
  creationSource: optional(id),
  pendingBackgroundTasks: optional(Schema.Array(Background)),
  pendingRuntimeRequest: Schema.NullOr(
    Schema.Struct({
      ...PendingRequest.fields,
      createdAt: date,
      userOnly: optional(Schema.Boolean),
    }),
  ),
  pendingGuestMessageCount: optional(Schema.Int),
  latestRunCompletedAt: optional(Schema.NullOr(date)),
  settledOverride: Schema.NullOr(Schema.Literals(["active", "settled"])),
  snoozedUntil: optional(Schema.NullOr(date)),
  snoozedAt: optional(Schema.NullOr(date)),
  pinnedAt: optional(Schema.NullOr(date)),
  autoSettleDisabledAt: optional(Schema.NullOr(date)),
});
export const Project = Schema.Struct({
  id,
  workspaceRoot: Schema.String,
  updatedAt: date,
});
const shellSnapshot = Schema.Struct({
  snapshotSequence: ordinal,
  threads: Schema.Array(ShellThread),
  archivedThreads: Schema.Array(ShellThread),
  projects: Schema.Array(Project),
});
export const ShellFrame = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: shellSnapshot,
    resolvedRepositoryIdentityRoots: optional(Schema.Array(Schema.String)),
  }),
  Schema.Struct({ kind: Schema.Literal("thread.updated"), sequence: ordinal, thread: ShellThread }),
  Schema.Struct({
    kind: Schema.Literal("thread.removed"),
    sequence: ordinal,
    threadId: SessionRef,
  }),
  Schema.Struct({ kind: Schema.Literal("project.updated"), sequence: ordinal, project: Project }),
  Schema.Struct({ kind: Schema.Literal("project.removed"), sequence: ordinal, projectId: id }),
  Schema.Struct({ kind: Schema.Literal("synchronized") }),
]);

export const Run = Schema.Struct({
  id,
  ordinal,
  status,
  userMessageId: id,
  queuePosition: optional(Schema.NullOr(Schema.Int)),
  queueHeld: optional(Schema.Boolean),
  startedAt: Schema.NullOr(date),
  completedAt: Schema.NullOr(date),
  delegatedTaskId: optional(id),
  providerThreadId: nullableId,
  activeAttemptId: nullableId,
  rootNodeId: nullableId,
});
export const Attempt = Schema.Struct({
  id,
  runId: id,
  rootNodeId: id,
  status: Schema.Literals([
    "pending",
    "running",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "superseded",
  ]),
  nativeThreadId: optional(id),
  providerThreadId: id,
  providerTurnId: nullableId,
});
export const Message = Schema.Struct({
  id,
  runId: nullableId,
  role: Schema.Literals(["user", "assistant", "system"]),
  createdBy: Schema.Literals(["user", "agent", "system"]),
  text: Schema.String,
  context: optional(context),
  attachments: Schema.Array(Attachment),
});
export const TurnItem = Schema.Struct({
  id,
  ordinal,
  threadId: SessionRef,
  runId: nullableId,
  nodeId: optional(nullableId),
  providerTurnId: optional(nullableId),
  type: id,
  status: itemStatus,
  title: Schema.NullOr(Schema.String),
  nativeItemRef: Schema.NullOr(NativeRef),
  text: optional(Schema.String),
  streaming: optional(Schema.Boolean),
  messageId: optional(id),
  context: optional(context),
  attachments: optional(Schema.Array(Attachment)),
  markdown: optional(Schema.String),
  message: optional(Schema.String),
  steps: optional(Schema.Array(Schema.Struct({ text: Schema.String, status: Schema.String }))),
  requestId: optional(id),
  toolName: optional(Schema.NullOr(Schema.String)),
  /** Where the engine says a tool came from; `key` is `mcp:<server>` for an MCP server's tool. */
  toolSource: optional(Schema.NullOr(Schema.Struct({ key: Schema.String }))),
  input: optional(Schema.Json),
  output: optional(Schema.Json),
  result: optional(Schema.Json),
  fileName: optional(Schema.String),
  diffStr: optional(Schema.String),
  failure: optional(
    Schema.Struct({
      message: Schema.String,
      code: optional(Schema.NullOr(Schema.String)),
      class: optional(Schema.String),
      retryable: optional(Schema.NullOr(Schema.Boolean)),
    }),
  ),
});
export const Subagent = Schema.Struct({
  id,
  runId: nullableId,
  parentNodeId: optional(id),
  childThreadId: Schema.NullOr(SessionRef),
  title: Schema.NullOr(Schema.String),
  origin: Schema.Literals(["provider_native", "app_owned"]),
  status: itemStatus,
});
export const ProviderSession = Schema.Struct({
  id,
  driver: id,
  status: Schema.Literals(["starting", "ready", "running", "waiting", "stopped", "error"]),
});
export const ProviderThread = Schema.Struct({
  id,
  driver: id,
  pendingBackgroundTasks: optional(Schema.Array(Background)),
  appThreadId: Schema.NullOr(SessionRef),
  status: Schema.String,
  nativeThreadRef: Schema.NullOr(NativeRef),
  forkedFrom: optional(
    Schema.NullOr(Schema.Struct({ providerThreadId: id, providerTurnId: optional(id) })),
  ),
  contextUsage: optional(
    Schema.NullOr(
      Schema.Struct({
        usedTokens: Schema.Number,
        maxTokens: optional(Schema.Number),
      }),
    ),
  ),
});
export const ProviderTurn = Schema.Struct({
  id,
  runAttemptId: nullableId,
  providerThreadId: id,
  ordinal: optional(ordinal),
  nativeThreadRef: optional(NativeRef),
  nativeTurnRef: Schema.NullOr(NativeRef),
  status: optional(Schema.String),
  tokenUsage: optional(
    Schema.Struct({ usedTokens: Schema.Number, maxTokens: optional(Schema.NullOr(Schema.Number)) }),
  ),
});
export const RuntimeRequest = Schema.Struct({
  id,
  kind: id,
  status: Schema.Literals(["pending", "resolved", "expired", "cancelled"]),
});
export const NodeRoot = Schema.Struct({ id, rootNodeId: id });
export const Projection = Schema.Struct({
  thread: Thread,
  runs: Schema.Array(Run),
  attempts: Schema.Array(Attempt),
  nodes: optional(Schema.Array(NodeRoot)),
  messages: Schema.Array(Message),
  subagents: Schema.Array(Subagent),
  providerThreads: Schema.Array(ProviderThread),
  providerSessions: Schema.Array(ProviderSession),
  providerTurns: Schema.Array(ProviderTurn),
  runtimeRequests: Schema.Array(RuntimeRequest),
  turnItems: Schema.Array(TurnItem),
  visibleTurnItems: Schema.Array(
    Schema.Struct({
      position: ordinal,
      visibility: Schema.Literals(["local", "inherited", "synthetic"]),
      item: TurnItem,
    }),
  ),
});
export const ThreadFrame = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshotSequence: ordinal,
    projection: Projection,
  }),
  Schema.Struct({
    kind: Schema.Literal("event"),
    sequence: ordinal,
    event: Schema.Struct({ type: id, threadId: SessionRef, payload: Schema.Unknown }),
  }),
  Schema.Struct({ kind: Schema.Literal("synchronized") }),
]);
export const LaunchReceipt = Schema.Struct({
  threadId: SessionRef,
  projection: Projection,
  sequence: optional(ordinal),
});

/** Viewer context is quoted as data and supplies no execution target. */
export const viewerNote = ({
  path,
  documentKey,
  title,
}: NonNullable<typeof PeContext.Type.viewer>) =>
  `Viewer at Send (read-only orientation; pass documentKey explicitly for Revit calls): ${JSON.stringify({ path, documentKey, title })}`;
