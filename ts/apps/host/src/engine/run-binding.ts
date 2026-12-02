import { readCredential, reveal, type Secret } from "@pe/host-contracts/credential-read";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { RunRef } from "@pe/agent-contracts";
import type { RunPhase } from "@pe/agent-contracts/pea-session";
import type { T3ContextRequest } from "@pe/mcps/server";
import { Deferred, Effect, FiberSet, Option } from "effect";
import {
  bindT3ContextExchange,
  mintT3RunContext,
  retireContext,
  T3ContextRefused,
} from "../control.ts";
import { RunRegistry } from "../run-registry.ts";
import { note, sha256Hex, type StateRoot } from "@pe/host-contracts/kinds";
import { engineDiagnostics } from "./diagnostic.ts";

export const noteClaudeMissedConnection = (machine: StateRoot, thread: string) => {
  const { reason, sessionId } = engineDiagnostics.claudeStartupNotice(thread);
  const path = sessionId ?? "unknown";
  note(machine, {
    class: "keep",
    place: "Pea Claude",
    path,
    sha256: sha256Hex(`${path}:${reason}`),
    reason,
  });
};

type CodexTurn = { readonly thread: string; readonly turn: string };
export type RunBindingEvent =
  | { readonly kind: "thread-lineage"; readonly thread: string; readonly parent: RunRef | null }
  | { readonly kind: "thread-deleted"; readonly thread: string }
  | { readonly kind: "claude-session"; readonly thread: string }
  | {
      readonly kind: "codex-native-child";
      readonly thread: string;
      readonly parentTurn: string;
      readonly codex: CodexTurn;
    }
  | {
      readonly kind: "claude-tool";
      /** Only Pea MCP items. The app thread owns the Claude process, including its native subagents. */
      readonly processThread: string;
      readonly toolUse: string;
      readonly ref: RunRef;
    }
  | {
      readonly kind: "run";
      readonly ref: RunRef;
      readonly phase: RunPhase;
      readonly userMessageId?: string;
      /** The provider thread and turn pair from the attempt belonging to this exact run. */
      readonly codex?: CodexTurn;
      readonly providerTurnId?: string;
    };

export interface RunBindingFeed {
  /** Replay known lineage and runs, then deliver ordered changes. Owned by the engine scope. */
  subscribe(listener: (event: RunBindingEvent) => void): () => void;
}

const key = (ref: RunRef | CodexTurn) =>
  JSON.stringify([ref.thread, ref.turn, "attempt" in ref ? ref.attempt : undefined]);
const closed: Partial<Record<RunPhase, "completed" | "failed" | "stopped">> = {
  completed: "completed",
  failed: "failed",
  interrupted: "stopped",
  cancelled: "stopped",
  rolled_back: "stopped",
};
const refused = (code: T3ContextRefused["code"], detail: string) =>
  new T3ContextRefused({ code, detail });

/** Run the feed and context exchange for as long as the sidecar owns this scope. */
export const attachRunBinding = Effect.fn("T3.attachRunBinding")(function* (
  feed: RunBindingFeed,
  exchangeSecret: Secret,
  startupNotice: (thread: string) => Effect.Effect<void> = (thread) =>
    engineDiagnostics.claudeStartupNotice(thread).warning,
) {
  const registry = yield* RunRegistry;
  const startupChecks = yield* FiberSet.make();
  const startCheck = yield* FiberSet.runtime(startupChecks)();
  const startup = new Map<string, "pending" | "connected" | "noticed">();
  const secret = Buffer.from(reveal(exchangeSecret));
  const claudeThreadCredential = (thread: string) =>
    readCredential(() =>
      createHmac("sha256", secret)
        .update(JSON.stringify(["claude", thread]))
        .digest("base64url"),
    );
  const lineage = new Map<string, RunRef | null>();
  const deleted = new Set<string>();
  const phases = new Map<string, RunPhase>();
  const userMessages = new Map<string, string>();
  const codex = new Map<string, RunRef | null>();
  const codexProviderTurns = new Map<string, RunRef | null>();
  const codexChildren = new Map<string, RunRef | null>();
  const claude = new Map<string, RunRef | null>();
  const activeRuns = new Map<string, Map<string, RunRef>>();
  const contexts = new Map<string, { readonly ref: RunRef; readonly token: Secret }>();
  let ended = false;
  let changed = Deferred.makeUnsafe<void>();
  const wake = () => {
    const waiting = changed;
    changed = Deferred.makeUnsafe();
    Deferred.doneUnsafe(waiting, Effect.void);
  };

  /** Call for each exact run being stopped, synchronously before interrupting T3. */
  const closePeRunAuthority = (ref: RunRef) => {
    registry.stop(ref);
    wake();
  };

  const index = (aliases: Map<string, RunRef | null>, alias: string, ref: RunRef) => {
    const existing = aliases.get(alias);
    aliases.set(
      alias,
      existing === undefined || (existing && key(existing) === key(ref)) ? { ...ref } : null,
    );
  };
  const apply = (event: RunBindingEvent) => {
    if (event.kind === "claude-session") {
      if (startup.has(event.thread) || deleted.has(event.thread)) return;
      startup.set(event.thread, "pending");
      startCheck(
        Effect.sleep("15 seconds").pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (startup.get(event.thread) !== "pending") return Effect.void;
              startup.set(event.thread, "noticed");
              return startupNotice(event.thread);
            }),
          ),
        ),
      );
      return;
    }
    if (event.kind === "thread-deleted") {
      startup.delete(event.thread);
      deleted.add(event.thread);
      for (const { ref } of contexts.values())
        if (ref.thread === event.thread) closePeRunAuthority(ref);
      return;
    }
    if (event.kind === "thread-lineage") {
      const existing = lineage.get(event.thread);
      if (!existing?.attempt || event.parent?.attempt)
        lineage.set(event.thread, event.parent && { ...event.parent });
      return;
    }
    if (event.kind === "claude-tool") {
      index(claude, key({ thread: event.processThread, turn: event.toolUse }), event.ref);
      return;
    }
    if (event.kind === "codex-native-child") {
      index(codexChildren, key(event.codex), { thread: event.thread, turn: event.parentTurn });
      return;
    }
    const { ref, phase } = event;
    const id = key(ref);
    if (event.userMessageId) userMessages.set(id, event.userMessageId);
    const previous = phases.get(id);
    const reason = previous && closed[previous];
    // Keep terminal evidence across replay and late run updates, including a late native turn ref.
    if (!reason) {
      phases.set(id, phase);
      const ended = closed[phase];
      if (ended) registry.close(ref, ended);
      if (ended === "stopped") registry.stop(ref);
      const active = activeRuns.get(ref.thread);
      if (ended || phase === "queued") {
        active?.delete(id);
        if (active?.size === 0) activeRuns.delete(ref.thread);
      } else if (active) {
        active.set(id, ref);
      } else {
        activeRuns.set(ref.thread, new Map([[id, ref]]));
      }
    }
    if (event.codex) index(codex, key(event.codex), ref);
    if (event.providerTurnId) index(codexProviderTurns, event.providerTurnId, ref);
  };
  const receive = (event: RunBindingEvent) => {
    apply(event);
    wake();
  };

  const ancestorsOf = (ref: RunRef) => {
    const seen = new Set([ref.thread]);
    const ancestors: RunRef[] = [];
    let thread = ref.thread;
    while (true) {
      const parent = lineage.get(thread);
      if (parent === null) return { ancestors, complete: true };
      if (parent === undefined || seen.has(parent.thread)) return { ancestors, complete: false };
      seen.add(parent.thread);
      ancestors.push(parent);
      thread = parent.thread;
    }
  };

  const awaitRun = Effect.fn("T3.awaitToolRun")(function* (
    evidence: Exclude<T3ContextRequest, { kind: "claude-startup" }>,
  ) {
    if (evidence.kind === "shell") {
      // Thread and secret attribute cooperative full-access calls, not hostile local callers.
      // Native subagent shells inherit the parent binding and its Stop fence.
      const active = activeRuns.get(evidence.thread);
      if (active && active.size > 1)
        return yield* refused(
          "run.none",
          "More than one run matches this call. Use Pea's MCP tools.",
        );
      const ref = active?.values().next().value;
      if (!ref) return yield* refused("run.none", "No active T3 run matches this shell.");
      return ref;
    }
    const [aliases, alias] =
      evidence.kind === "codex"
        ? [codex, key(evidence)]
        : [claude, key({ thread: evidence.thread, turn: evidence.toolUse })];
    // A tools/call can arrive before its provider item reaches the feed. Await changes to the
    // projection for a bounded interval. The HTTP request owns the wait and its interruption.
    while (!ended) {
      if (evidence.kind === "claude" && deleted.has(evidence.thread))
        return yield* refused("run.closed", "This T3 thread was deleted.");
      let ref = aliases.get(alias);
      if (evidence.kind === "codex" && ref === undefined) {
        const child = codexChildren.get(alias);
        if (child && deleted.has(child.thread))
          return yield* refused("run.closed", "This T3 subagent thread was deleted.");
        ref = child ? codexProviderTurns.get(child.turn) : child;
      }
      if (ref === null)
        return yield* refused(
          "run.none",
          "More than one run matches this call. Use Pea's MCP tools.",
        );
      if (ref) {
        const id = key(ref);
        const phase = phases.get(id);
        const lineage = ancestorsOf(ref);
        if (
          registry.isStopped(ref, lineage.ancestors) ||
          deleted.has(ref.thread) ||
          (phase && closed[phase])
        )
          return ref;
        if (phase && phase !== "queued" && lineage.complete) return ref;
      }
      yield* Deferred.await(changed);
    }
    return yield* refused("t3.disabled", "The T3 context exchange has stopped.");
  });

  const exchange = Effect.fn("T3.exchangeContext")(function* (
    credential: Secret,
    evidence: T3ContextRequest,
  ) {
    const given = Buffer.from(reveal(credential));
    const expected =
      evidence.kind === "claude"
        ? Buffer.from(reveal(claudeThreadCredential(evidence.thread)))
        : secret;
    if (
      secret.length === 0 ||
      given.length !== expected.length ||
      !timingSafeEqual(given, expected)
    )
      return yield* refused("context.unknown", "The T3 exchange credential is invalid.");
    if (evidence.kind !== "codex" && deleted.has(evidence.thread))
      return yield* refused("run.closed", "This T3 thread was deleted.");
    // Claude's process can start before its first run appears and be reused by later turns.
    if (evidence.kind === "claude-startup") {
      startup.set(evidence.thread, "connected");
      return { context: claudeThreadCredential(evidence.thread) };
    }
    const matched = yield* awaitRun(evidence).pipe(Effect.timeoutOption("3 seconds"));
    if (Option.isNone(matched))
      return yield* refused(
        "run.none",
        evidence.kind === "codex"
          ? "T3 has no run or parent-run link for this Codex turn. Call Pea from the parent turn or through a T3-delegated thread."
          : "No T3 run matches this tool call.",
      );
    if (ended) return yield* refused("t3.disabled", "The T3 context exchange has stopped.");
    const ref = matched.value;
    const id = key(ref);
    const phase = phases.get(id);
    const { ancestors, complete } = ancestorsOf(ref);
    if (
      registry.isStopped(ref, ancestors) ||
      deleted.has(ref.thread) ||
      (evidence.kind === "claude" && deleted.has(evidence.thread)) ||
      (phase && closed[phase])
    )
      return yield* refused("run.closed", "This T3 run has ended.");
    if (!phase || phase === "queued" || !complete)
      return yield* refused("run.none", "This T3 run has not started.");
    const existing = contexts.get(id);
    if (existing) return { context: existing.token };
    if (!registry.register(ref, ancestors, userMessages.get(id)))
      return yield* refused("run.closed", "This T3 run identity cannot be reopened.");
    const root = ancestors.at(-1) ?? ref;
    const token = mintT3RunContext({ kind: "pea", thread: ref.thread, run: ref, root }, registry);
    contexts.set(id, { ref, token });
    return { context: token };
  });
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const unsubscribe = feed.subscribe(receive);
      const unbind = bindT3ContextExchange(exchange);
      return { unbind, unsubscribe };
    }),
    ({ unbind, unsubscribe }) =>
      Effect.sync(() => {
        unbind();
        ended = true;
        wake();
        unsubscribe();
        for (const { ref, token } of contexts.values()) {
          closePeRunAuthority(ref);
          retireContext(token);
        }
      }),
  );
  return { closePeRunAuthority };
});
