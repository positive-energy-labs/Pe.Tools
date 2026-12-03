import { Effect, Schema } from "effect";
import { PE_TOOL_SERVER, type SessionRef } from "@pe/agent-contracts/pea-session";
import type { RunBindingEvent, RunBindingFeed } from "./run-binding.ts";
import { phase } from "./view.ts";
import * as Wire from "./wire.ts";

type ProviderTurn = typeof Wire.ProviderTurn.Type;
type Projection = typeof Wire.Projection.Type;
type Thread = typeof Wire.Thread.Type;
type Run = typeof Wire.Run.Type;
type Ref = Extract<RunBindingEvent, { kind: "run" }>["ref"];

export function makeBindingFeed() {
  const listeners = new Set<(event: RunBindingEvent) => void>();
  // This replay cache is only for binding a new listener. T3 retains the authoritative history.
  const replay = new Map<string, RunBindingEvent>();
  const publish = (event: RunBindingEvent) => {
    const key =
      event.kind === "run"
        ? JSON.stringify([
            event.kind,
            event.ref.thread,
            event.ref.turn,
            event.ref.attempt,
            event.codex?.thread,
            event.codex?.turn,
          ])
        : event.kind === "claude-tool"
          ? JSON.stringify([event.kind, event.processThread, event.toolUse])
          : event.kind === "codex-native-child"
            ? JSON.stringify([event.kind, event.codex.thread, event.codex.turn])
            : JSON.stringify([event.kind, event.thread]);
    replay.delete(key);
    replay.set(key, event);
    if (replay.size > 8192) {
      const oldest = replay.keys().next();
      if (!oldest.done) replay.delete(oldest.value);
    }
    for (const listener of listeners) listener(event);
  };
  const feed: RunBindingFeed = {
    subscribe(listener) {
      for (const event of replay.values()) if (event.kind === "thread-lineage") listener(event);
      for (const event of replay.values()) if (event.kind !== "thread-lineage") listener(event);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { feed, publish };
}

export class BindingProjection {
  private readonly runs = new Map<string, Run>();
  private readonly attempts = new Map<string, typeof Wire.Attempt.Type>();
  private readonly nativeThreads = new Map<string, typeof Wire.ProviderThread.Type>();
  private readonly nativeTurns = new Map<string, ProviderTurn>();
  private readonly nodeRoots = new Map<string, string>();

  constructor(
    private readonly session: SessionRef,
    private readonly publish: (event: RunBindingEvent) => void,
    private readonly child: (id: SessionRef, parent: Ref, active: boolean) => void,
  ) {}

  private lineage(thread: Thread) {
    const fork = thread.forkedFrom;
    if (thread.lineage.parentThreadId === null)
      this.publish({ kind: "thread-lineage", thread: thread.id, parent: null });
    else if (fork?.type === "run")
      this.publish({
        kind: "thread-lineage",
        thread: thread.id,
        parent: { thread: fork.threadId, turn: fork.runId },
      });
    // A subagent's own thread has only a node id. The parent projection owns its run identity.
  }

  private subagent(record: typeof Wire.Subagent.Type) {
    const attempt = record.runId && this.attemptForNode(record.runId, record.parentNodeId);
    if (record.childThreadId && record.runId && attempt)
      this.child(
        record.childThreadId,
        { thread: this.session, turn: record.runId, attempt: attempt.id },
        record.status === "pending" || record.status === "running" || record.status === "waiting",
      );
  }

  private attemptForNode(runId: string, nodeId?: string | null) {
    const attempts = [...this.attempts.values()].filter(({ runId: id }) => id === runId);
    const root = nodeId && (this.nodeRoots.get(nodeId) ?? nodeId);
    return (
      attempts.find(({ rootNodeId }) => rootNodeId === root) ??
      (attempts.length === 1 ? attempts[0] : undefined)
    );
  }

  private providerSession(record: typeof Wire.ProviderSession.Type) {
    if (record.driver === "claudeAgent" && record.status !== "stopped" && record.status !== "error")
      this.publish({ kind: "claude-session", thread: this.session });
  }

  private item(record: typeof Wire.TurnItem.Type) {
    const native = record.nativeItemRef;
    const turn = record.providerTurnId && this.nativeTurns.get(record.providerTurnId);
    const attempt =
      (turn && turn.runAttemptId && this.attempts.get(turn.runAttemptId)) ||
      (record.runId && this.attemptForNode(record.runId, record.nodeId));
    if (
      record.runId &&
      attempt &&
      native?.driver === "claudeAgent" &&
      native.nativeId &&
      record.toolName?.startsWith(`mcp__${PE_TOOL_SERVER}__`)
    )
      this.publish({
        kind: "claude-tool",
        processThread: record.threadId,
        toolUse: native.nativeId,
        ref: { thread: this.session, turn: record.runId, attempt: attempt.id },
      });
  }

  private run(run: Run, attemptId = run.activeAttemptId, observedTurn?: ProviderTurn) {
    const attempt = attemptId ? this.attempts.get(attemptId) : undefined;
    if (!attempt) return;
    if (
      run.activeAttemptId !== attempt.id &&
      (attempt.status === "pending" || attempt.status === "running")
    )
      return;
    const turn =
      observedTurn ??
      (attempt?.providerTurnId ? this.nativeTurns.get(attempt.providerTurnId) : undefined);
    const nativeThread = turn ? this.nativeThreads.get(turn.providerThreadId) : undefined;
    const codexThread =
      turn?.nativeThreadRef?.nativeId ??
      attempt?.nativeThreadId ??
      nativeThread?.nativeThreadRef?.nativeId;
    const codexTurn =
      turn?.nativeTurnRef?.driver === "codex" ? turn.nativeTurnRef.nativeId : undefined;
    this.publish({
      kind: "run",
      ref: { thread: this.session, turn: run.id, attempt: attempt.id },
      phase:
        attempt.status === "superseded"
          ? "interrupted"
          : attempt.status === "pending" || attempt.status === "running"
            ? phase(run.status)
            : attempt.status,
      userMessageId: run.userMessageId,
      ...(codexThread && codexTurn && turn
        ? { codex: { thread: codexThread, turn: codexTurn }, providerTurnId: turn.id }
        : {}),
    });
  }

  private nativeChildTurn(turn: ProviderTurn) {
    // T3 links the initial native subagent turn to the spawning provider turn. A later
    // child turn can run under a different parent, so it cannot reuse the spawn link.
    if (turn.runAttemptId !== null || turn.ordinal !== 1) return;
    const thread = this.nativeThreads.get(turn.providerThreadId);
    const parentTurn = thread?.forkedFrom?.providerTurnId;
    const nativeThread = thread?.nativeThreadRef;
    const nativeTurn = turn.nativeTurnRef;
    if (
      thread?.appThreadId === this.session &&
      parentTurn &&
      nativeThread?.driver === "codex" &&
      nativeThread.nativeId &&
      nativeTurn?.driver === "codex" &&
      nativeTurn.nativeId
    )
      this.publish({
        kind: "codex-native-child",
        thread: this.session,
        parentTurn,
        codex: { thread: nativeThread.nativeId, turn: nativeTurn.nativeId },
      });
  }

  load(projection: Projection) {
    this.runs.clear();
    this.attempts.clear();
    this.nativeThreads.clear();
    this.nativeTurns.clear();
    this.nodeRoots.clear();
    this.lineage(projection.thread);
    for (const record of projection.providerSessions) this.providerSession(record);
    for (const record of projection.attempts) this.attempts.set(record.id, record);
    for (const node of projection.nodes ?? []) this.nodeRoots.set(node.id, node.rootNodeId);
    for (const record of projection.subagents) this.subagent(record);
    for (const record of projection.providerThreads) this.nativeThreads.set(record.id, record);
    for (const record of projection.providerTurns) {
      this.nativeTurns.set(record.id, record);
      this.nativeChildTurn(record);
    }
    for (const run of projection.runs) {
      this.runs.set(run.id, run);
      for (const attempt of projection.attempts)
        if (attempt.runId === run.id) this.run(run, attempt.id);
    }
    for (const item of projection.turnItems) this.item(item);
  }

  apply = Effect.fn("T3BindingProjection.apply")(function* (
    this: BindingProjection,
    event: Extract<typeof Wire.ThreadFrame.Type, { kind: "event" }>["event"],
  ) {
    if (event.threadId !== this.session) return;
    const payload = event.payload;
    switch (event.type) {
      case "provider-session.attached":
      case "provider-session.updated":
        this.providerSession(yield* Schema.decodeUnknownEffect(Wire.ProviderSession)(payload));
        break;
      case "thread.created":
        this.lineage(yield* Schema.decodeUnknownEffect(Wire.Thread)(payload));
        break;
      case "thread.deleted":
        this.publish({ kind: "thread-deleted", thread: this.session });
        break;
      case "run.created":
      case "run.updated": {
        const run = yield* Schema.decodeUnknownEffect(Wire.Run)(payload);
        this.runs.set(run.id, run);
        this.run(run);
        break;
      }
      case "run-attempt.created":
      case "run-attempt.updated": {
        const attempt = yield* Schema.decodeUnknownEffect(Wire.Attempt)(payload);
        this.attempts.set(attempt.id, attempt);
        const run = this.runs.get(attempt.runId);
        if (run) this.run(run, attempt.id);
        break;
      }
      case "provider-thread.updated": {
        const thread = yield* Schema.decodeUnknownEffect(Wire.ProviderThread)(payload);
        this.nativeThreads.set(thread.id, thread);
        if (thread.forkedFrom?.providerTurnId)
          for (const turn of this.nativeTurns.values())
            if (turn.providerThreadId === thread.id) this.nativeChildTurn(turn);
        break;
      }
      case "provider-turn.updated": {
        const turn = yield* Schema.decodeUnknownEffect(Wire.ProviderTurn)(payload);
        this.nativeTurns.set(turn.id, turn);
        this.nativeChildTurn(turn);
        const attempt = turn.runAttemptId ? this.attempts.get(turn.runAttemptId) : undefined;
        const run = attempt ? this.runs.get(attempt.runId) : undefined;
        if (run && attempt) this.run(run, attempt.id, turn);
        break;
      }
      case "turn-item.updated":
        this.item(yield* Schema.decodeUnknownEffect(Wire.TurnItem)(payload));
        break;
      case "subagent.updated":
        this.subagent(yield* Schema.decodeUnknownEffect(Wire.Subagent)(payload));
        break;
      case "node.updated": {
        const node = yield* Schema.decodeUnknownEffect(Wire.NodeRoot)(payload);
        this.nodeRoots.set(node.id, node.rootNodeId);
        break;
      }
    }
  });
}
