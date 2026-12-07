import type {
  BridgeError as FrozenBridgeError,
  NoRevitSession as FrozenNoRevitSession,
  DoorEvidence,
  NativeOutcome,
  NativeAnswer,
  DoorFailure,
} from "./request-contracts.d.ts";
import { Clock, Context, Deferred, Effect, Exit, Option, Queue, Ref, Schema } from "effect";
import { randomUUID } from "node:crypto";
import type {
  DocumentActTarget,
  DocumentKey,
  ShellActRefusal,
  ShellDispatchFence,
} from "@pe/agent-contracts";
import { documentActTargetSchema, documentKeySchema, sameOpenFence } from "@pe/agent-contracts";
import { resolveDocumentKey } from "@pe/agent-contracts/target";
import type { QueueHolder } from "@pe/agent-contracts/value";
import type { nativeDispatchDeclaration } from "./native-declaration.ts";
import type { BridgeDocument } from "./bridge.ts";
import { RequestIdentity } from "./request-identity.ts";
import type { ReadingDemand } from "./native-read.ts";
import { isReadEffect } from "@pe/host-contracts/contracts";
import type { BridgeStateSnapshot, Lane, ValidationIssue } from "@pe/host-contracts/contracts";
import { BridgeWireCodes } from "@pe/host-contracts/pe-revit-contract";

const CANCEL_OP = "op.cancel";
const matchesAct = (act: DocumentActTarget, row: BridgeStateSnapshot["openDocuments"][number]) =>
  row.key === act.key && !!row.fence && sameOpenFence(row.fence, act.fence);
type SentAct = { act: DocumentActTarget; sessionId?: string };
type DispatchRefusal = { kind: "cancelled" | "refused"; message: string };

/**
 * Owner ruling 5: who remembers a catalogued read's confirmed open. The journal sets it around an
 * action's prepare, so a plan's read (any reader, not only shared flights) fences its caller's write.
 */
export const NativeReadRecorder = Context.Reference<((act: DocumentActTarget) => void) | null>(
  "NativeReadRecorder",
  { defaultValue: () => null },
);

export type ShellDispatchPort = {
  capture(target: DocumentActTarget): ShellDispatchFence;
  refusal(fence: ShellDispatchFence): ShellActRefusal | undefined;
};

/** Job-owned evidence; no completed-id registry. Freshness must be supplied by read admission. */
export interface NativeDispatchHandle {
  /** `ranOn`: the exact act of the open the reply confirmed (owner ruling 5); null when none. */
  readonly answer: Effect.Effect<
    NativeAnswer<unknown, "unavailable"> & { readonly ranOn: DocumentActTarget | null },
    DoorFailure
  >;
  readonly terminal: Effect.Effect<NativeOutcome>;
}

export interface DispatchPorts {
  nativeDispatchDeclaration: typeof nativeDispatchDeclaration;
  command(): string | undefined;
  commandLeafRefusal(key: string, command: string | undefined): string | null;
  bridgeValidateDispatch(id: string): Promise<DispatchRefusal | null>;
  bridgeDispatchRefusal(id: string): Promise<DispatchRefusal | null>;
  recordBridgeQueue(
    key: string,
    id: string,
    session: string,
    phase: "queued" | "started",
    depth: number,
    waitMs?: number,
  ): Promise<unknown>;
}

/** One SDK operation send: typed body, exact document act (when targeting a document), and derived-command attribution. */
export type SdkOpRequest = {
  readonly requestId: string;
  readonly key: string;
  readonly body: unknown;
  readonly target: DocumentActTarget | null;
  readonly via?: string;
};

export type SdkOpOutcome =
  | { readonly kind: "ok"; readonly value: unknown; readonly ranOn: DocumentActTarget | null }
  | { readonly kind: "unsettled"; readonly message: string; readonly code: string }
  | { readonly kind: "failed"; readonly error: BridgeError };

export type SdkTerminalOutcome = "Succeeded" | "Failed" | "Cancelled";

export type SdkCancelResult = {
  readonly requestId: string;
  readonly cancelled: boolean;
  readonly message: string;
};

export type SdkSessionTransport = {
  readonly sendOp: (
    request: SdkOpRequest,
    beforeWrite?: () => BridgeError | undefined,
  ) => Effect.Effect<void, BridgeError>;
  readonly cancelOp: (requestId: string) => Effect.Effect<SdkCancelResult, BridgeError>;
  // Observed selector metadata, never process identity or custody authority.
  readonly lane: Lane | null;
  readonly sourceRoot: string | null;
  readonly installedRoot: string | null;
  readonly serviceName: string;
  readonly sdkSessionId: string | null;
  readonly buildStamp: string | null;
};

export type Session = {
  readonly requests: Ref.Ref<ReadonlyMap<string, DispatchedRequest>>;
  readonly sessionId: string;
  readonly processId: number;
  readonly processStartUtcUnixMs: number | null;
  /** The current SDK session transport; null once the process incarnation ends. */
  readonly transport: Ref.Ref<SdkSessionTransport | null>;
  readonly state: Ref.Ref<BridgeStateSnapshot>;
  // One worker fiber per session, forked in the bridge scope, takes `line` in FIFO order: one op
  // at a time, no priority, no preemption. `depth` bounds waiting + running at limits.entries.
  readonly line: Queue.Queue<Job>;
  readonly depth: Ref.Ref<number>;
  holder: QueueHolder;
  readonly holderListeners: Set<(holder: QueueHolder) => void>;
  /** Done when this process incarnation ends: death evidence the pid probe cannot see. */
  readonly ended: Deferred.Deferred<void>;
};

type JobAnswer = {
  readonly value: unknown;
  readonly documentKey: DocumentKey | null;
  readonly ranOn: DocumentActTarget | null;
};
type JobState = "queued" | "running" | "sent" | "left";

type Job = {
  readonly operationKey: string;
  readonly payload: unknown;
  readonly payloadSignature: string;
  readonly bytes: number;
  readonly targetDocumentKey: DocumentKey | undefined;
  readonly act: DocumentActTarget | null;
  readonly namedSession: string | undefined;
  readonly writes: boolean;
  readonly resend: boolean;
  readonly rememberSend: boolean;
  readonly shellFence: { owner: ShellDispatchPort; fence: ShellDispatchFence } | undefined;
  readonly requestId: string;
  readonly demand?: ReadingDemand;
  readonly label?: string;
  /** The ALS command context, captured at enqueue: the worker fiber does not inherit it. */
  readonly command: string | undefined;
  readonly reply: Deferred.Deferred<SdkOpOutcome, BridgeError>;
  readonly result: Deferred.Deferred<JobAnswer, BridgeError | NoRevitSession>;
  readonly terminal: Deferred.Deferred<NativeOutcome>;
  readonly retired: Deferred.Deferred<void>;
  readonly state: Ref.Ref<JobState>;
  /**
   * Set when the caller's answer fails while Revit may still own the dispatch: the request stays
   * tracked under this reply, and the worker holds the slot until late settlement or process exit.
   */
  readonly owed: Ref.Ref<Deferred.Deferred<SdkOpOutcome, BridgeError> | null>;
  readonly depth: number;
  readonly queuedAt: number;
};

export const DispatchLimits = Context.Reference<{ entries: number; itemBytes: number }>(
  "DispatchLimits",
  {
    defaultValue: () => ({ entries: 8, itemBytes: 16 * 1024 * 1024 }),
  },
);
/** Revoked ids awaiting a request that may never queue; the oldest fall off past this. */
const MAX_REVOKED_BEFORE_QUEUE = 1024;

export type DispatchedRequest = {
  readonly operationKey: string;
  readonly reply: Deferred.Deferred<SdkOpOutcome, BridgeError>;
  readonly requestId: string;
  readonly phase: "queued" | "dispatched" | "cancelled";
  readonly terminal?: Deferred.Deferred<NativeOutcome>;
  readonly job?: Job;
};

/**
 * Process-death evidence for a session in reconciliation. The default asks the OS whether the pid
 * exists (signal 0); EPERM means it exists.
 */
export const RevitProcessAlive = Context.Reference<(processId: number) => boolean>(
  "RevitProcessAlive",
  {
    defaultValue: () => (processId) => {
      try {
        process.kill(processId, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
  },
);

const DEATH_PROBE_INTERVAL = "1 second";

export type BridgeEvidence = DoorEvidence & {
  readonly issues?: ReadonlyArray<ValidationIssue> | null;
  readonly nativeOutcome?: string;
  /** Revit never saw the request. */
  readonly notDispatched?: true;
  /** Revit answered the request with a settled verdict, so its outcome is known. */
  readonly dispatched?: true;
  readonly result?: unknown;
  readonly resolvedTarget?: { readonly session: string; readonly document: string | null };
};

/** Native outcomes in which Revit refused the request before running it. */
const REFUSED_OUTCOMES = new Set<string>([
  BridgeWireCodes.CancelledBeforeDispatch,
  BridgeWireCodes.TimedOutBeforeDispatch,
  BridgeWireCodes.QueueUnresponsive,
  BridgeWireCodes.QueueDisposed,
  "CancelledBeforeDispatch",
  "RefusedQueueUnresponsive",
  "RefusedQueueDisposed",
]);

const nativeOutcomes = {
  "never-dispatched": true,
  "native-cancel-requested": true,
  "native-acknowledged": true,
  committed: true,
  "unknown-until-reconciled": true,
} satisfies Record<NativeOutcome, true>;
const nativeOutcomeSchema = Schema.declare<NativeOutcome>(
  (value): value is NativeOutcome =>
    typeof value === "string" && Object.hasOwn(nativeOutcomes, value),
);

/** A native operation failed or was refused on the Revit side. */
export class BridgeError
  extends Schema.TaggedError<BridgeError>()("BridgeError", {
    message: Schema.String,
    evidence: Schema.Any,
    status: Schema.Number,
    problem: Schema.String,
    nativeOutcome: Schema.optionalKey(nativeOutcomeSchema),
  })
  implements FrozenBridgeError
{
  declare readonly evidence: BridgeEvidence;
  constructor(
    fields: Pick<
      FrozenBridgeError,
      "message" | "status" | "problem" | "evidence" | "nativeOutcome"
    >,
  );
  constructor(message: string, status: number, evidence?: BridgeEvidence);
  constructor(
    fields:
      | string
      | Pick<FrozenBridgeError, "message" | "status" | "problem" | "evidence" | "nativeOutcome">,
    status = 503,
    evidence: BridgeEvidence = {},
  ) {
    if (typeof fields !== "string") {
      super({ ...fields, evidence: fields.evidence ?? {} });
      return;
    }
    const code = evidence.nativeOutcome ?? rootIssueCode(evidence.issues);
    super({
      message: fields,
      status,
      evidence,
      problem: "bridge",
      nativeOutcome:
        evidence.notDispatched || REFUSED_OUTCOMES.has(code ?? "")
          ? "never-dispatched"
          : evidence.dispatched
            ? "native-acknowledged"
            : "unknown-until-reconciled",
    });
  }
  get statusCode() {
    return this.status;
  }
  get nativeCode(): string | undefined {
    return this.evidence.nativeOutcome ?? rootIssueCode(this.evidence.issues);
  }
  /** What happened to the action, decided from typed fields only, never from message text. */
  get outcome(): "refused" | "cancelled" | "failed" | "unknown" {
    if (this.evidence.notDispatched || REFUSED_OUTCOMES.has(this.nativeCode ?? ""))
      return "refused";
    if (!this.evidence.dispatched) return "unknown";
    return this.statusCode === 499 ? "cancelled" : "failed";
  }
}

const rootIssueCode = (issues: ReadonlyArray<ValidationIssue> | null | undefined) =>
  issues?.length === 1 && issues[0]?.instancePath === "$" ? issues[0].code : undefined;

const terminalOutcome = (outcome: SdkTerminalOutcome): SdkOpOutcome => {
  const code = `Terminal${outcome}`;
  const message = `Revit finished this request after answering it (${outcome}); no payload was returned.`;
  return {
    kind: "failed",
    error: new BridgeError(
      message,
      outcome === "Cancelled" ? 499 : outcome === "Failed" ? 500 : 502,
      {
        nativeOutcome: code,
        ...(outcome === "Succeeded" ? {} : { dispatched: true as const }),
      },
    ),
  };
};

/** No attached Revit answers what was asked: `asked` names it, `attached` lists what is there. */
export class NoRevitSession
  extends Schema.TaggedError<NoRevitSession>()("NoRevitSession", {
    message: Schema.String,
    status: Schema.Number,
    problem: Schema.String,
    evidence: Schema.optionalKey(Schema.Any),
    nativeOutcome: Schema.optionalKey(nativeOutcomeSchema),
    asked: Schema.optionalKey(Schema.String),
    attached: Schema.optionalKey(Schema.Array(Schema.String)),
  })
  implements FrozenNoRevitSession
{
  constructor(
    fields: Partial<
      Pick<FrozenNoRevitSession, "message" | "status" | "problem" | "evidence" | "nativeOutcome">
    > & { asked?: string; attached?: readonly string[] } = {},
  ) {
    super({
      message: fields.asked
        ? `No attached Revit session is ${fields.asked} (attached: ${fields.attached?.length ? fields.attached.join(", ") : "none"}).`
        : "No Revit session is connected to the bridge.",
      status: 503,
      problem: "no-revit-session",
      ...fields,
    });
  }
}

const serializeForBound = Effect.fn("Dispatcher.serializeForBound")(function* (payload: unknown) {
  return yield* Effect.try({
    try: () => JSON.stringify(payload ?? {}),
    catch: (error) => new BridgeError(String(error), 400, { notDispatched: true }),
  });
});

const trackRequest = (
  requests: Ref.Ref<ReadonlyMap<string, DispatchedRequest>>,
  request: DispatchedRequest,
) => Ref.update(requests, (live) => new Map(live).set(request.requestId, request));

const forgetRequest = (
  requests: Ref.Ref<ReadonlyMap<string, DispatchedRequest>>,
  requestId: string,
) =>
  Ref.update(requests, (live) => {
    const next = new Map(live);
    next.delete(requestId);
    return next;
  });

/** Routes one typed SDK operation outcome to the mailbox holding its request id. */
export const completeSdkOp = Effect.fn("Dispatcher.completeSdkOp")(function* (
  requests: Ref.Ref<ReadonlyMap<string, DispatchedRequest>>,
  requestId: string,
  outcome: SdkOpOutcome,
) {
  const request = (yield* Ref.get(requests)).get(requestId);
  if (!request) {
    yield* Effect.logWarning(`SDK operation outcome for an unknown requestId=${requestId}`);
    return false;
  }
  if (request.phase !== "dispatched") return false;
  if (request.terminal && outcome.kind !== "unsettled") {
    const native =
      outcome.kind === "ok"
        ? "native-acknowledged"
        : (outcome.error.nativeOutcome ?? "unknown-until-reconciled");
    yield* Deferred.succeed(request.terminal, native);
  }
  yield* Deferred.succeed(request.reply, outcome);
  return true;
});

export const makeDispatcher = (ports: DispatchPorts) =>
  Effect.gen(function* () {
    const limits = yield* DispatchLimits;
    if (
      !Number.isSafeInteger(limits.entries) ||
      limits.entries < 1 ||
      !Number.isSafeInteger(limits.itemBytes) ||
      limits.itemBytes < 1
    )
      return yield* Effect.die(new Error("Dispatcher bounds must be positive safe integers"));
    const bridgeScope = yield* Effect.scope;
    const processAlive = yield* RevitProcessAlive;
    const sessions = yield* Ref.make(new Map<string, Session>());
    // Caller-owned IDs can be resubmitted. Keep the original routing evidence even when the
    // connection or document ends, including sends whose transport reports an uncertain failure.
    const sentActs = new Map<string, SentAct>();
    const priorSend = (id: string | undefined) => (id === undefined ? undefined : sentActs.get(id));
    const fleetDeferred = new BridgeError("Fleet duplicate deferred dispatch", 409, {
      notDispatched: true,
    });
    let fleetChanged = Deferred.makeUnsafe<void>();
    const notifyFleetChange = Effect.sync(() => {
      const previous = fleetChanged;
      fleetChanged = Deferred.makeUnsafe<void>();
      Deferred.doneUnsafe(previous, Effect.void);
    });
    yield* Effect.addFinalizer(() => Ref.set(sessions, new Map()));

    const observeHolder = (id: string, notify: (holder: QueueHolder) => void) => {
      const registry = Ref.getUnsafe(sessions);
      const session =
        registry.get(id) ??
        [...registry.values()].find(
          (candidate) => Ref.getUnsafe(candidate.transport)?.sdkSessionId === id,
        );
      if (!session) return () => {};
      session.holderListeners.add(notify);
      notify(session.holder);
      return () => void session.holderListeners.delete(notify);
    };

    const documentAddress = (key: DocumentKey) => {
      const rows = [...Ref.getUnsafe(sessions).values()].flatMap((session) =>
        Ref.getUnsafe(session.transport)
          ? Ref.getUnsafe(session.state).openDocuments.filter((row) => row.key === key)
          : [],
      );
      return rows.length === 1 ? rows[0]?.address : undefined;
    };

    const setHolder = (session: Session, holder: QueueHolder) => {
      session.holder = holder;
      for (const notify of session.holderListeners) {
        try {
          notify(holder);
        } catch {
          session.holderListeners.delete(notify);
        }
      }
    };

    /** A session is targetable only while a transport is attached. */
    const attached = Effect.fn("Dispatcher.attached")(function* (
      bridgeSessionId: string | undefined,
    ) {
      const session = bridgeSessionId ? (yield* Ref.get(sessions)).get(bridgeSessionId) : undefined;
      const transport = session ? yield* Ref.get(session.transport) : null;
      return session && transport ? { session, transport } : undefined;
    });

    const sessionFor = Effect.fn("Dispatcher.sessionFor")(function* (
      bridgeSessionId: string | undefined,
      key: DocumentKey | undefined,
      namedSession?: string,
    ) {
      if (!key) {
        const named = (yield* attached(bridgeSessionId))?.session;
        return named ?? (yield* Effect.fail(new NoRevitSession()));
      }
      const live: Session[] = [];
      for (const session of (yield* Ref.get(sessions)).values())
        if (
          (namedSession === undefined || session.sessionId === namedSession) &&
          (yield* Ref.get(session.transport))
        )
          live.push(session);
      const holders = live.flatMap((session) =>
        Ref.getUnsafe(session.state)
          .openDocuments.filter((row) => row.key === key)
          .map(() => session),
      );
      const refuse = (message: string) =>
        Effect.fail(new BridgeError(message, 409, { notDispatched: true }));
      if (holders.length > 1)
        return yield* refuse("ambiguous: more than one open document holds this key");
      const session = holders[0];
      if (!session) return yield* refuse("document-closed: no open document holds this key");
      if (bridgeSessionId && bridgeSessionId !== session.sessionId)
        return yield* refuse("document-closed: the document is not open in the named session");
      return session;
    });

    const sessionForAct = Effect.fn("Dispatcher.sessionForAct")(function* (
      act: DocumentActTarget,
      named: string | undefined,
      prior: SentAct | undefined,
      namedSession?: string,
    ) {
      const live = [...(yield* Ref.get(sessions)).values()].filter((session) =>
        Ref.getUnsafe(session.transport),
      );
      if (namedSession !== undefined) {
        const match = live.find((session) => session.sessionId === namedSession);
        if (match) return match;
        return yield* new BridgeError(
          "document-closed: the named session is no longer attached",
          409,
          { notDispatched: true },
        );
      }
      const session =
        live.find((session) => session.sessionId === prior?.sessionId) ??
        live.find((session) => session.sessionId === named) ??
        live.find((session) =>
          Ref.getUnsafe(session.state).openDocuments.some((row) => matchesAct(act, row)),
        ) ??
        (prior &&
          (live.find((session) =>
            Ref.getUnsafe(session.state).openDocuments.some(
              (row) => row.fence?.incarnationId === act.fence.incarnationId,
            ),
          ) ??
            live[0]));
      if (session) return session;
      if (!live.length || prior) return yield* new NoRevitSession();
      return yield* new BridgeError("document-closed: the admitted document row is absent", 409, {
        notDispatched: true,
      });
    });

    const retireSession = Effect.fn("Dispatcher.retireSession")(function* (
      session: Session,
      reason: string,
    ) {
      yield* closeLine(session, reason);
      yield* Ref.update(sessions, (current) => {
        if (current.get(session.sessionId) !== session) return current;
        const next = new Map(current);
        next.delete(session.sessionId);
        return next;
      });
    });

    const hasDispatched = (session: Session) =>
      Effect.map(Ref.get(session.requests), (requests) =>
        [...requests.values()].some((request) => request.phase === "dispatched"),
      );

    const settleLoss = Effect.fn("Dispatcher.settleLoss")(function* (session: Session) {
      if ((yield* Ref.get(session.transport)) !== null) return;
      if (yield* hasDispatched(session)) return;
      yield* retireSession(session, "Revit bridge disconnected before this request reached it.");
    });

    const processDeath = (
      session: Session,
      operationKey: string,
      terminal?: Deferred.Deferred<NativeOutcome>,
    ) =>
      Effect.gen(function* () {
        while (true) {
          if ((yield* Ref.get(session.transport)) === null && !processAlive(session.processId)) {
            if (terminal) yield* Deferred.succeed(terminal, "unknown-until-reconciled");
            return yield* Effect.fail(
              new BridgeError(
                `Revit process ${session.processId} exited before answering '${operationKey}'; its outcome is unknown.`,
                503,
                { uncertainty: "process-exit" },
              ),
            );
          }
          yield* Effect.sleep(DEATH_PROBE_INTERVAL);
        }
      }).pipe(
        Effect.raceFirst(
          Effect.andThen(
            Deferred.await(session.ended).pipe(
              Effect.andThen(
                terminal ? Deferred.succeed(terminal, "unknown-until-reconciled") : Effect.void,
              ),
            ),
            Effect.fail(
              new BridgeError(
                `Revit process ${session.processId} ended before answering '${operationKey}'; its outcome is unknown.`,
                503,
                { uncertainty: "process-exit" },
              ),
            ),
          ),
        ),
      );

    /** The session incarnation ended: close the line unsent and settle dispatched work unknown. */
    const endIncarnation = Effect.fn("Dispatcher.endIncarnation")(function* (session: Session) {
      yield* Ref.set(session.transport, null);
      yield* retireSession(
        session,
        "The Revit process incarnation ended before this request reached it.",
      );
      yield* Deferred.succeed(session.ended, undefined);
      yield* notifyFleetChange;
    });

    /**
     * Late terminal settlement for a reconciling request. Completes the current reply so the
     * serial worker releases the slot. Settles once; duplicates are ignored.
     */
    const settleTerminal = Effect.fn("Dispatcher.settleTerminal")(function* (
      session: Session,
      requestId: string,
      outcome: SdkTerminalOutcome,
    ) {
      const settled = terminalOutcome(outcome);
      while (true) {
        const request = (yield* Ref.get(session.requests)).get(requestId);
        if (request?.phase !== "dispatched") {
          yield* Effect.logInfo(
            `SDK late terminal for ${requestId} ignored: no dispatched request holds it`,
          );
          return;
        }
        if (request.terminal) yield* Deferred.succeed(request.terminal, "native-acknowledged");
        if (yield* Deferred.succeed(request.reply, settled)) return;
        const next = yield* Deferred.make<SdkOpOutcome, BridgeError>();
        yield* Deferred.succeed(next, settled);
        const armed = yield* Ref.modify(session.requests, (live) => {
          const current = live.get(requestId);
          return current?.reply === request.reply
            ? ([true, new Map(live).set(requestId, { ...current, reply: next })] as const)
            : ([false, live] as const);
        });
        if (armed) return;
      }
    });

    let revocation: Effect.Effect<void, BridgeError> = Effect.void;
    let shellDispatch: ShellDispatchPort | undefined;
    const bindShellDispatch = (owner: ShellDispatchPort) => {
      shellDispatch = owner;
      return () => {
        if (shellDispatch === owner) shellDispatch = undefined;
      };
    };

    const runCancelOp = Effect.fn("Dispatcher.runCancelOp")(function* (
      session: Session,
      targetRequestId: string,
    ) {
      const transport = yield* Ref.get(session.transport);
      if (!transport) return yield* Effect.fail(new NoRevitSession());
      return yield* transport.cancelOp(targetRequestId);
    });

    const invokeJob = Effect.fn("Dispatcher.invokeJob")(function* (session: Session, job: Job) {
      const { requestId, operationKey, command, reply, owed } = job;
      const provenanceRefusal = ports.commandLeafRefusal(operationKey, command);
      if (provenanceRefusal && !job.resend)
        return yield* Effect.fail(new BridgeError(provenanceRefusal, 403, { notDispatched: true }));
      let dispatchedOn: SdkSessionTransport | undefined;
      while (true) {
        const fence = revocation;
        if (!job.resend) yield* fence;
        const live = (yield* Ref.get(sessions)).get(session.sessionId);
        if (live !== session || !(yield* Ref.get(session.transport)))
          return yield* Effect.fail(new NoRevitSession());
        const state = yield* Ref.get(session.state);
        if (
          job.targetDocumentKey &&
          !job.act &&
          !state.openDocuments.some((doc) => doc.key === job.targetDocumentKey)
        )
          return yield* Effect.fail(
            new BridgeError("The selected document key closed before dispatch", 409, {
              notDispatched: true,
            }),
          );
        if (!job.resend) {
          const invalid = yield* Effect.promise(() => ports.bridgeValidateDispatch(requestId));
          if (invalid)
            return yield* Effect.fail(
              new BridgeError(invalid.message, invalid.kind === "cancelled" ? 499 : 409, {
                notDispatched: true,
              }),
            );
        }
        const refusal = !job.resend
          ? yield* Effect.promise(() => ports.bridgeDispatchRefusal(requestId))
          : null;
        const transport = yield* Ref.get(session.transport);
        if (!transport) return yield* Effect.fail(new NoRevitSession());
        const phase = yield* Ref.modify(
          session.requests,
          (
            requests,
          ): readonly [
            "cancelled" | "waiting" | "dispatched" | { refusal: DispatchRefusal },
            ReadonlyMap<string, DispatchedRequest>,
          ] => {
            if (!job.resend && requests.get(requestId)?.phase === "cancelled")
              return ["cancelled", requests] as const;
            if (!job.resend && fence !== revocation) return ["waiting", requests] as const;
            if (refusal) return [{ refusal }, requests] as const;
            if (job.demand && !job.demand.current()) return ["cancelled", requests] as const;
            const next = new Map(requests);
            next.set(requestId, {
              operationKey,
              requestId,
              reply,
              phase: "dispatched",
              terminal: job.terminal,
              job,
            });
            return ["dispatched", next] as const;
          },
        );
        if (phase === "dispatched") {
          dispatchedOn = transport;
          break;
        }
        if (typeof phase !== "string")
          return yield* Effect.fail(
            new BridgeError(phase.refusal.message, phase.refusal.kind === "cancelled" ? 499 : 403, {
              notDispatched: true,
            }),
          );
        if (phase === "cancelled")
          return yield* Effect.fail(
            new BridgeError(`'${operationKey}' was cancelled before dispatch.`, 499, {
              notDispatched: true,
              nativeOutcome: BridgeWireCodes.CancelledBeforeDispatch,
            }),
          );
      }

      // From here an SDK op may be posted: a stopped worker reports `unknown`.
      yield* Ref.set(job.state, "sent");
      let refusedAtSend: BridgeError | undefined;
      let waitForFleet: Deferred.Deferred<void> | undefined;
      let resolvedTarget: DocumentActTarget | null = job.act;
      const beforeWrite = () => {
        const refuse = (message: string) =>
          (refusedAtSend = new BridgeError(message, 409, { notDispatched: true }));
        if (Ref.getUnsafe(session.transport) !== dispatchedOn)
          return refuse("The Revit connection moved before dispatch");
        if (job.act) {
          if (!job.resend) {
            const act = job.act;
            const local = Ref.getUnsafe(session.state).openDocuments;
            const matching = local.filter((row) => row.key === act.key);
            const anotherProcess =
              job.namedSession === undefined &&
              [...Ref.getUnsafe(sessions).values()].some(
                (candidate) =>
                  candidate !== session &&
                  Ref.getUnsafe(candidate.transport) &&
                  Ref.getUnsafe(candidate.state).openDocuments.some((row) => row.key === act.key),
              );
            if (anotherProcess && matching.length) {
              waitForFleet = fleetChanged;
              return (refusedAtSend = fleetDeferred);
            }
            if (!matching.some((row) => matchesAct(act, row)))
              return refuse(
                local.some((row) => row.key === act.key)
                  ? "stale-fence: the admitted document row is absent"
                  : "document-closed: the admitted document row is absent",
              );
          }
          if (job.rememberSend && !job.resend)
            sentActs.set(requestId, { act: job.act, sessionId: session.sessionId });
        } else if (job.targetDocumentKey) {
          // Key-only reads resolve their exact open fence at the send gate (writes without an exact act were refused at enqueue).
          const roster = [...Ref.getUnsafe(sessions).values()]
            .filter(
              (candidate) =>
                (job.namedSession === undefined || candidate.sessionId === job.namedSession) &&
                Ref.getUnsafe(candidate.transport),
            )
            .flatMap((candidate) =>
              Ref.getUnsafe(candidate.state).openDocuments.map((row) => ({ ...row, candidate })),
            );
          const resolved = resolveDocumentKey(job.targetDocumentKey, roster);
          if (resolved.kind === "ambiguous")
            return refuse("ambiguous: more than one open document holds this key");
          if (resolved.kind !== "resolved" || resolved.document.candidate !== session)
            return refuse("document-closed: the document is no longer open in the named session");
          const parsed = documentActTargetSchema.safeParse({
            key: resolved.document.key,
            fence: resolved.document.fence,
          });
          if (!parsed.success)
            return refuse("The SDK document inventory is unavailable or the opening has changed");
          resolvedTarget = parsed.data;
        }
        if (job.shellFence) {
          const { owner, fence } = job.shellFence;
          if (owner === shellDispatch) owner.refusal(fence);
        }
      };

      const precheck = beforeWrite();
      if (precheck) {
        yield* Ref.set(job.state, "running");
        if (waitForFleet) {
          yield* Ref.update(session.requests, (requests) => {
            const request = requests.get(requestId);
            return request?.phase === "dispatched"
              ? new Map(requests).set(requestId, { ...request, phase: "queued" })
              : requests;
          });
          yield* Deferred.await(waitForFleet);
        }
        return yield* Effect.fail(precheck);
      }

      const delivered = yield* Effect.exit(
        dispatchedOn!.sendOp(
          {
            requestId,
            key: operationKey,
            body: job.payload,
            target: resolvedTarget,
            ...(command !== undefined ? { via: command } : {}),
          },
          beforeWrite,
        ),
      );
      if (refusedAtSend) {
        yield* Ref.set(job.state, "running");
        if (waitForFleet) {
          yield* Ref.update(session.requests, (requests) => {
            const request = requests.get(requestId);
            return request?.phase === "dispatched"
              ? new Map(requests).set(requestId, { ...request, phase: "queued" })
              : requests;
          });
          yield* Deferred.await(waitForFleet);
        }
        return yield* Effect.fail(refusedAtSend);
      }
      if (Exit.isFailure(delivered)) {
        yield* Ref.set(owed, reply);
        return yield* Effect.fail(
          new BridgeError(
            `Sending '${operationKey}' to Revit failed; it may have been delivered, so its outcome is unknown.`,
            503,
            { uncertainty: "lost-response" },
          ),
        );
      }
      yield* Ref.set(owed, reply);

      const outcome = yield* Deferred.await(reply).pipe(
        Effect.raceFirst(processDeath(session, operationKey, job.terminal)),
        Effect.onInterrupt(() => cancelInFlight(session, requestId, reply)),
      );
      if (outcome.kind !== "unsettled") yield* Ref.set(owed, null);
      if (outcome.kind === "unsettled") {
        // Rule 11: the caller's answer fails now, while the serial worker holds the slot until late settlement.
        yield* Ref.set(owed, yield* awaitAgain(session, requestId, reply));
        return yield* Effect.fail(
          new BridgeError(outcome.message, 504, {
            nativeOutcome: outcome.code,
          }),
        );
      }
      if (outcome.kind === "failed") return yield* Effect.fail(outcome.error);
      return {
        value: outcome.value,
        documentKey: documentKeySchema.safeParse(outcome.ranOn?.key ?? null).data ?? null,
        ranOn: outcome.ranOn,
      };
    });

    const releaseRequest = (session: Session, requestId: string) =>
      Effect.andThen(forgetRequest(session.requests, requestId), settleLoss(session));

    const awaitAgain = Effect.fn("Dispatcher.awaitAgain")(function* (
      session: Session,
      requestId: string,
      previous: Deferred.Deferred<SdkOpOutcome, BridgeError>,
    ) {
      const fresh = yield* Deferred.make<SdkOpOutcome, BridgeError>();
      return yield* Ref.modify(session.requests, (live) => {
        const request = live.get(requestId);
        if (request && request.reply !== previous) return [request.reply, live] as const;
        return request
          ? ([fresh, new Map(live).set(requestId, { ...request, reply: fresh })] as const)
          : ([fresh, live] as const);
      });
    });

    const reconcile = (session: Session, job: Job): Effect.Effect<void> =>
      Effect.flatMap(Ref.get(job.owed), (first) =>
        first ? reconcileFrom(session, job, first) : Effect.void,
      );

    const reconcileFrom = (
      session: Session,
      job: Job,
      first: Deferred.Deferred<SdkOpOutcome, BridgeError>,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        let reply: Deferred.Deferred<SdkOpOutcome, BridgeError> | null = first;
        yield* Effect.logWarning(
          `Revit queue reconciling op=${job.operationKey} request=${job.requestId} session=${session.sessionId}: holding the slot until terminal evidence`,
        );
        while (reply) {
          const settled: Deferred.Deferred<SdkOpOutcome, BridgeError> = reply;
          const evidence: Exit.Exit<SdkOpOutcome, BridgeError> = yield* Deferred.await(
            settled,
          ).pipe(
            Effect.raceFirst(processDeath(session, job.operationKey, job.terminal)),
            Effect.onInterrupt(() => cancelInFlight(session, job.requestId, settled)),
            Effect.exit,
          );
          reply =
            Exit.isSuccess(evidence) && evidence.value.kind === "unsettled"
              ? yield* awaitAgain(session, job.requestId, settled)
              : null;
          if (!reply)
            yield* Effect.logInfo(
              `Revit queue reconciled op=${job.operationKey} request=${job.requestId} outcome=${
                Exit.isSuccess(evidence)
                  ? evidence.value.kind === "ok"
                    ? "ok"
                    : evidence.value.kind === "failed"
                      ? (evidence.value.error.nativeCode ?? "failed")
                      : evidence.value.code
                  : "unknown"
              }`,
            );
        }
      });

    const revokedBeforeQueue = new Set<string>();
    const rememberRevoked = (requestId: string) => {
      revokedBeforeQueue.add(requestId);
      for (const oldest of revokedBeforeQueue) {
        if (revokedBeforeQueue.size <= MAX_REVOKED_BEFORE_QUEUE) break;
        revokedBeforeQueue.delete(oldest);
      }
    };

    const cancelQueuedRequest = Effect.fn("Dispatcher.cancelQueuedRequest")(function* (
      requestId: string,
    ) {
      let known = false;
      for (const session of (yield* Ref.get(sessions)).values()) {
        const cancelled = yield* Ref.modify(session.requests, (requests) => {
          const request = requests.get(requestId);
          if (request?.phase !== "queued") return [false, requests] as const;
          const next = new Map(requests);
          next.set(requestId, { ...request, phase: "cancelled" });
          return [true, next] as const;
        });
        if (cancelled) {
          yield* notifyFleetChange;
          const jobs = yield* Effect.sync(() => {
            const all: Job[] = [];
            for (let n = Queue.sizeUnsafe(session.line); n > 0; n--) {
              const next = Queue.takeUnsafe(session.line);
              if (next && Exit.isSuccess(next)) all.push(next.value);
            }
            Queue.offerAllUnsafe(session.line, all);
            return all;
          });
          const job = jobs.find((item) => item.requestId === requestId);
          if (job) {
            yield* Deferred.fail(
              job.result,
              new BridgeError("Cancelled before dispatch", 499, { notDispatched: true }),
            );
            yield* leave(session, job);
          }
          return true;
        }
        known ||= (yield* Ref.get(session.requests)).has(requestId);
      }
      if (!known) rememberRevoked(requestId);
      return false;
    });

    const cancelQueued = (requestIds: Effect.Effect<readonly string[], BridgeError>) =>
      Effect.gen(function* () {
        const previous = revocation;
        const settled = yield* Deferred.make<void, BridgeError>();
        revocation = Deferred.await(settled);
        return yield* Effect.gen(function* () {
          yield* previous;
          const ids = yield* requestIds;
          for (const id of ids) yield* cancelQueuedRequest(id);
        }).pipe(Effect.onExit((exit) => Deferred.done(settled, exit)));
      });

    const cancelRequest = Effect.fn("Dispatcher.cancelRequest")(function* (requestId: string) {
      for (const session of (yield* Ref.get(sessions)).values()) {
        const request = (yield* Ref.get(session.requests)).get(requestId);
        if (!request || (request.terminal && Deferred.isDoneUnsafe(request.terminal))) continue;
        const target = {
          session: session.sessionId,
          document: null,
          documentKey: null,
          ranOn: null,
        };
        if (request.phase === "dispatched") {
          const value = yield* runCancelOp(session, requestId);
          return { value, target };
        }
        yield* cancelQueuedRequest(requestId);
        return {
          value: {
            cancelled: true,
            requestId,
            message: `Request '${requestId}' had not reached Revit; it will not be dispatched.`,
          },
          target,
        };
      }
      return null;
    });

    const namedDocumentSession = Effect.fnUntraced(function* (
      document: BridgeDocument,
      act: DocumentActTarget | null,
    ) {
      if (document.kind === "key" && document.session !== undefined) return document.session;
      const key = act?.key ?? (document.kind === "key" ? document.key : undefined);
      const identity = Option.getOrUndefined(yield* Effect.serviceOption(RequestIdentity));
      return key && key === identity?.scope.documentKey
        ? identity.scope.bridgeSessionId
        : undefined;
    });

    const invoke = Effect.fn("Dispatcher.invoke")(function* (
      operationKey: string,
      payload: unknown,
      documentAct: DocumentActTarget | null,
      bridgeSessionId: string | undefined,
      document: BridgeDocument,
      requestId: string | undefined,
    ) {
      if (operationKey === CANCEL_OP) {
        const named = (payload as { requestId?: unknown } | null)?.requestId;
        if (typeof named !== "string" || !named.length)
          return yield* Effect.fail(
            new BridgeError("Cancellation requires the original request ID", 400, {
              notDispatched: true,
            }),
          );
        const known = yield* cancelRequest(named);
        if (known) return known;
        if (!bridgeSessionId)
          for (const live of (yield* Ref.get(sessions)).values())
            if (yield* Ref.get(live.transport))
              return {
                value: {
                  cancelled: false,
                  requestId: named,
                  message: `Request '${named}' is not in flight; nothing to cancel.`,
                },
                target: { session: live.sessionId, document: null, documentKey: null, ranOn: null },
              };
        const session = yield* sessionFor(bridgeSessionId, undefined);
        const value = yield* runCancelOp(session, named);
        return {
          value,
          target: { session: session.sessionId, document: null, documentKey: null, ranOn: null },
        };
      }

      const prior = priorSend(requestId);
      if (operationKey === "document.temporary.release") {
        const expected = documentActTargetSchema.safeParse(
          payload && typeof payload === "object" && "expectedFence" in payload
            ? payload.expectedFence
            : undefined,
        );
        if (!expected.success && !prior)
          return yield* new BridgeError(
            "stale-fence: temporary release requires its acquisition act",
            409,
            { notDispatched: true },
          );
        if (expected.success) documentAct = expected.data;
      }
      if (prior) documentAct = { key: documentAct?.key ?? prior.act.key, fence: prior.act.fence };
      const namedSession = yield* namedDocumentSession(document, documentAct);
      const session = yield* documentAct
        ? sessionForAct(documentAct, bridgeSessionId, prior, namedSession)
        : sessionFor(
            bridgeSessionId,
            document.kind === "key" ? document.key : undefined,
            namedSession,
          );

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(
          enqueue(
            session,
            operationKey,
            payload,
            documentAct,
            document,
            namedSession,
            requestId,
            undefined,
            undefined,
            restore,
          ),
          (handle) => restore(handle.answer),
        ),
      );
    });

    const enqueue = Effect.fn("Dispatcher.enqueue")(function* (
      session: Session,
      operationKey: string,
      payload: unknown,
      documentAct: DocumentActTarget | null,
      selection: BridgeDocument,
      namedSession: string | undefined,
      requestId?: string,
      demand?: ReadingDemand,
      label?: string,
      restoreCaller?: typeof Effect.interruptible,
    ) {
      const state = yield* Ref.get(session.state);
      const key = documentAct?.key ?? (selection.kind === "key" ? selection.key : undefined);
      const held = key ? state.openDocuments.filter((row) => row.key === key) : [];
      if (key && !documentAct && held.length !== 1)
        return yield* Effect.fail(
          new BridgeError(
            held.length
              ? "ambiguous: more than one open document holds this key"
              : "document-closed: no open document holds this key",
            409,
            { notDispatched: true },
          ),
        );
      const targetDocumentKey = key;
      const definition = ports.nativeDispatchDeclaration(operationKey);
      if (definition && definition.needs !== "nothing" && !key)
        return yield* new BridgeError("missing: this operation requires a document key", 409, {
          notDispatched: true,
        });
      const writes = !definition || !isReadEffect(definition.effect);
      if (!definition && targetDocumentKey !== undefined)
        return yield* Effect.fail(
          new BridgeError(
            `'${operationKey}' has no catalog declaration for document dispatch`,
            409,
            { notDispatched: true },
          ),
        );
      // W1-3C-P3: Every document write must name an exact act (key + fence); never synthesize a fence from inventory.
      if (writes && definition && definition.needs !== "nothing" && !documentAct)
        return yield* Effect.fail(
          new BridgeError(`'${operationKey}' writes a document but names no exact act`, 409, {
            notDispatched: true,
          }),
        );
      const targetDocumentFence = documentAct?.fence;
      const owner = shellDispatch;
      const target = targetDocumentFence
        ? documentActTargetSchema.safeParse({ key: targetDocumentKey, fence: targetDocumentFence })
        : undefined;
      if (target && !target.success)
        return yield* Effect.fail(
          new BridgeError("The document action lacks an exact SDK key and fence", 409, {
            notDispatched: true,
          }),
        );
      const shellFence =
        owner && target?.success ? { owner, fence: owner.capture(target.data) } : undefined;

      const command = ports.command();
      const recorder = yield* NativeReadRecorder;
      const reader = writes ? undefined : recorder;
      const script =
        operationKey === "scripting.execute" && payload && typeof payload === "object"
          ? payload
          : null;
      const mode = script && "permissionMode" in script ? script.permissionMode : undefined;
      const inline = !script || !("sourcePath" in script) || script.sourcePath == null;
      const scriptRead = mode === "ReadOnly" || (inline && mode == null);
      const scriptReader = script && scriptRead ? recorder : undefined;
      const wireId = requestId ?? randomUUID();
      const handle = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const wait = restoreCaller ?? restore;
          const payloadSignature = yield* serializeForBound(payload);
          for (const actor of (yield* Ref.get(sessions)).values()) {
            let previous = (yield* Ref.get(actor.requests)).get(wireId);
            while (previous) {
              const original = previous.job;
              if (!original?.act || !original.rememberSend || !writes)
                return yield* Effect.fail(
                  new BridgeError("Duplicate native request id", 409, { notDispatched: true }),
                );
              const transport = yield* Ref.get(actor.transport);
              if (
                priorSend(wireId) &&
                actor === session &&
                transport &&
                previous.phase === "dispatched" &&
                original.operationKey === operationKey &&
                original.payloadSignature === payloadSignature &&
                original.targetDocumentKey === targetDocumentKey
              ) {
                const resend = transport
                  .sendOp({
                    requestId: wireId,
                    key: operationKey,
                    body: original.payload,
                    target: original.act,
                    ...(original.command !== undefined ? { via: original.command } : {}),
                  })
                  .pipe(Effect.exit);
                if (!(yield* Deferred.isDone(original.result)))
                  return {
                    answer: resend.pipe(Effect.andThen(Deferred.await(original.result))),
                    terminal: Deferred.await(original.terminal),
                    nativeRequestId: wireId,
                  };
                if (yield* Ref.get(original.owed)) yield* wait(resend);
              }
              yield* wait(Deferred.await(original.retired));
              previous = (yield* Ref.get(actor.requests)).get(wireId);
            }
          }

          const sent = priorSend(wireId);
          const act = target?.data ?? null;
          const bytes =
            Buffer.byteLength(payloadSignature) +
            Buffer.byteLength(operationKey) +
            Buffer.byteLength(wireId) +
            Buffer.byteLength(targetDocumentKey ?? "") +
            Buffer.byteLength(targetDocumentFence ? JSON.stringify(targetDocumentFence) : "") +
            Buffer.byteLength(command ?? "");
          if (bytes > limits.itemBytes)
            return yield* Effect.fail(
              new BridgeError("Native dispatch item exceeds its byte bound", 413, {
                notDispatched: true,
              }),
            );
          const depth = yield* Ref.updateAndGet(session.depth, (n) => n + 1);
          if (depth > limits.entries) {
            yield* Ref.update(session.depth, (n) => n - 1);
            return yield* Effect.fail(
              new BridgeError(
                `Revit queue is full (${limits.entries} waiting). Retry '${operationKey}' shortly.`,
                423,
                { notDispatched: true },
              ),
            );
          }
          const job: Job = {
            operationKey,
            payload: payload ?? {},
            payloadSignature,
            bytes,
            targetDocumentKey,
            act: sent && act ? { key: act.key, fence: sent.act.fence } : act,
            namedSession,
            writes,
            resend: !!sent,
            rememberSend: writes && requestId !== undefined,
            shellFence,
            requestId: wireId,
            demand,
            label,
            command,
            reply: yield* Deferred.make<SdkOpOutcome, BridgeError>(),
            result: yield* Deferred.make<JobAnswer, BridgeError | NoRevitSession>(),
            terminal: yield* Deferred.make<NativeOutcome>(),
            retired: yield* Deferred.make<void>(),
            state: yield* Ref.make<JobState>("queued"),
            owed: yield* Ref.make<Deferred.Deferred<SdkOpOutcome, BridgeError> | null>(null),
            depth,
            queuedAt: yield* Clock.currentTimeMillis,
          };
          yield* trackRequest(session.requests, {
            operationKey,
            requestId: wireId,
            reply: job.reply,
            terminal: job.terminal,
            job,
            phase: revokedBeforeQueue.delete(wireId) ? "cancelled" : "queued",
          });
          return yield* Effect.gen(function* () {
            if (depth > 1)
              yield* restore(
                Effect.promise(() =>
                  ports
                    .recordBridgeQueue(operationKey, wireId, session.sessionId, "queued", depth)
                    .catch((error) => {
                      console.error("Queue receipt persistence failed", error);
                    }),
                ),
              );
            yield* Effect.logInfo(
              `Revit queue queued op=${operationKey} session=${session.sessionId} depth=${depth}`,
            );
            if (!(yield* Queue.offer(session.line, job)))
              return yield* Effect.fail(new NoRevitSession());
            return {
              answer: Deferred.await(job.result).pipe(Effect.ensuring(leave(session, job))),
              terminal: Deferred.await(job.terminal),
              nativeRequestId: wireId,
            };
          }).pipe(
            Effect.onExit((exit) => (Exit.isFailure(exit) ? leave(session, job) : Effect.void)),
          );
        }),
      );
      return {
        terminal: handle.terminal,
        nativeRequestId: handle.nativeRequestId,
        answer: Effect.map(handle.answer, (result) => {
          const { documentKey, ranOn: act } = result;
          const document = documentKey
            ? state.openDocuments.find((row) => row.key === documentKey)
            : undefined;
          if (reader && act) reader(act);
          if (
            scriptReader &&
            act &&
            result.value &&
            typeof result.value === "object" &&
            "status" in result.value &&
            result.value.status === "Succeeded"
          )
            scriptReader(act);
          return {
            value: result.value,
            target: {
              session: session.sessionId,
              document: document?.address ?? null,
              documentKey,
              ranOn: act,
            },
          };
        }),
      };
    });

    const invokeHandle = Effect.fn("Dispatcher.invokeHandle")(function* (
      operationKey: string,
      payload: unknown,
      bridgeSessionId: string | undefined,
      document: BridgeDocument,
      requestId: string | undefined,
      demand: ReadingDemand | undefined,
      label: string | undefined,
    ) {
      if (operationKey === CANCEL_OP)
        return yield* Effect.fail(
          new BridgeError("Use invoke for out-of-band cancellation", 400, { notDispatched: true }),
        );
      const prior = priorSend(requestId);
      const act = prior
        ? { key: document.kind === "key" ? document.key : prior.act.key, fence: prior.act.fence }
        : document.kind === "key" && document.fence
          ? { key: document.key, fence: document.fence }
          : null;
      const namedSession = yield* namedDocumentSession(document, act);
      const session = yield* act
        ? sessionForAct(act, bridgeSessionId, prior, namedSession)
        : sessionFor(
            bridgeSessionId,
            document.kind === "key" ? document.key : undefined,
            namedSession,
          );
      const handle = yield* enqueue(
        session,
        operationKey,
        payload,
        act,
        document,
        namedSession,
        requestId,
        demand,
        label,
      );
      return {
        terminal: handle.terminal,
        answer: Effect.map(handle.answer, (result) => ({
          value: result.value,
          nativeRequestId: handle.nativeRequestId,
          actualTarget: {
            processIncarnation: {
              pid: session.processId,
              startedAt: session.processStartUtcUnixMs!,
            },
            openDocumentLifetime: result.target.ranOn ?? { kind: "session-only" as const },
          },
          freshness: { freshnessGeneration: null, freshnessEvidence: "unavailable" as const },
          cost: {},
          outcome: "native-acknowledged" as const,
          ranOn: result.target.ranOn,
        })),
      } satisfies NativeDispatchHandle;
    });

    const retire = (session: Session, job: Job): Effect.Effect<void> =>
      Effect.gen(function* () {
        if ((yield* Ref.get(job.state)) !== "sent")
          yield* Deferred.succeed(job.terminal, "never-dispatched");
        else yield* Deferred.interrupt(job.terminal);
        yield* releaseRequest(session, job.requestId);
        yield* Ref.update(session.depth, (n) => n - 1);
        yield* Deferred.succeed(job.retired, undefined);
      });

    const claimQueued = (job: Job) =>
      Ref.modify(job.state, (state) =>
        state === "queued" ? ([true, "left"] as const) : ([false, state] as const),
      );

    const leave = Effect.fn("Dispatcher.leave")(function* (session: Session, job: Job) {
      if (!(yield* claimQueued(job))) return;
      yield* Deferred.fail(
        job.result,
        new BridgeError("Waiter left before dispatch", 499, { notDispatched: true }),
      );
      const refused = yield* Effect.sync(() => {
        const kept: Job[] = [];
        for (let n = Queue.sizeUnsafe(session.line); n > 0; n--) {
          const next = Queue.takeUnsafe(session.line);
          if (next && Exit.isSuccess(next) && next.value !== job) kept.push(next.value);
        }
        return Queue.offerAllUnsafe(session.line, kept);
      });
      yield* retire(session, job);
      for (const other of refused) {
        if (!(yield* claimQueued(other))) continue;
        yield* Deferred.fail(
          other.result,
          new BridgeError("The Revit bridge line closed before this request reached it.", 503, {
            notDispatched: true,
          }),
        );
        yield* retire(session, other);
      }
    });

    const runJob = (
      session: Session,
      job: Job,
      restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        const started = yield* Ref.modify(job.state, (state) =>
          state === "queued" ? ([true, "running"] as const) : ([false, state] as const),
        );
        if (!started) return;
        const { requestId, operationKey } = job;
        const holder = {
          requestId,
          operationKey,
          label:
            job.label ?? ports.nativeDispatchDeclaration(operationKey)?.displayName ?? operationKey,
        };
        setHolder(session, holder);
        yield* restore(
          Effect.gen(function* () {
            const startedAt = yield* Clock.currentTimeMillis;
            yield* Effect.promise(() =>
              ports
                .recordBridgeQueue(
                  job.operationKey,
                  job.requestId,
                  session.sessionId,
                  "started",
                  job.depth,
                  startedAt - job.queuedAt,
                )
                .catch((error) => {
                  console.error("Queue receipt persistence failed", error);
                }),
            );
            yield* Effect.logInfo(
              `Revit queue started op=${job.operationKey} session=${session.sessionId} depth=${job.depth} wait_ms=${startedAt - job.queuedAt}`,
            );
            const exit = yield* Effect.exit(
              invokeJob(session, job).pipe(
                Effect.retry({ while: (error) => error === fleetDeferred }),
              ),
            );
            yield* Deferred.done(job.result, exit);
            yield* reconcile(session, job);
            yield* Effect.logInfo(
              `Revit queue completed op=${job.operationKey} session=${session.sessionId} duration_ms=${(yield* Clock.currentTimeMillis) - startedAt}`,
            );
          }),
        ).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : Effect.flatMap(Ref.get(job.state), (state) =>
                  Deferred.fail(
                    job.result,
                    state === "sent"
                      ? new BridgeError(
                          "The host bridge stopped while Revit ran this request; its outcome is unknown here.",
                          503,
                          { uncertainty: "lost-response" },
                        )
                      : new BridgeError(
                          "The host bridge stopped before this request reached Revit.",
                          503,
                          { notDispatched: true },
                        ),
                  ),
                ),
          ),
          Effect.ensuring(
            retire(session, job).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (session.holder === holder) setHolder(session, null);
                }),
              ),
            ),
          ),
        );
      });

    const closeLine = Effect.fn("Dispatcher.closeLine")(function* (
      session: Session,
      reason: string,
    ) {
      yield* Queue.interrupt(session.line);
      const waiting = yield* Queue.clear(session.line).pipe(
        Effect.catchCause(() => Effect.succeed([] as Job[])),
      );
      for (const job of waiting) {
        if (!(yield* claimQueued(job))) continue;
        yield* Deferred.fail(job.result, new BridgeError(reason, 503, { notDispatched: true }));
        yield* retire(session, job);
      }
    });

    const serve = (session: Session) =>
      Effect.forever(
        Effect.uninterruptibleMask((restore) =>
          Effect.flatMap(restore(Queue.take(session.line)), (job) => runJob(session, job, restore)),
        ),
      ).pipe(
        Effect.ensuring(
          closeLine(session, "The host bridge stopped before this request reached Revit."),
        ),
      );

    const cancelInFlight = (
      session: Session,
      requestId: string,
      reply: Deferred.Deferred<SdkOpOutcome, BridgeError>,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* Effect.forkChild(runCancelOp(session, requestId).pipe(Effect.ignore));
        yield* Deferred.await(reply);
      }).pipe(Effect.timeout("5 seconds"), Effect.exit, Effect.asVoid);

    const register = (input: {
      sessionId: string;
      processId: number;
      processStartUtcUnixMs: number | null;
      transport: SdkSessionTransport;
      state: BridgeStateSnapshot;
    }) =>
      Effect.gen(function* () {
        const session: Session = {
          sessionId: input.sessionId,
          processId: input.processId,
          processStartUtcUnixMs: input.processStartUtcUnixMs,
          requests: yield* Ref.make<ReadonlyMap<string, DispatchedRequest>>(new Map()),
          transport: yield* Ref.make<SdkSessionTransport | null>(input.transport),
          state: yield* Ref.make(input.state),
          line: yield* Queue.unbounded<Job>(),
          depth: yield* Ref.make(0),
          holder: null,
          holderListeners: new Set(),
          ended: yield* Deferred.make<void>(),
        };
        yield* Effect.forkIn(serve(session), bridgeScope);
        yield* Ref.update(sessions, (map) => new Map(map).set(session.sessionId, session));
        return session;
      });

    const retention = (session: Session) =>
      Effect.sync(() => {
        const jobs: Job[] = [];
        for (let n = Queue.sizeUnsafe(session.line); n > 0; n--) {
          const next = Queue.takeUnsafe(session.line);
          if (next && Exit.isSuccess(next)) jobs.push(next.value);
        }
        Queue.offerAllUnsafe(session.line, jobs);
        return {
          lineJobs: jobs.length,
          lineBytes: jobs.reduce((total, job) => total + job.bytes, 0),
        };
      });

    return {
      retention,
      bindShellDispatch,
      sessions,
      attached,
      settleLoss,
      endIncarnation,
      settleTerminal,
      invoke,
      invokeHandle,
      observeHolder,
      documentAddress,
      cancelQueued,
      notifyFleetChange,
      register,
    };
  });
