import {
  Cause,
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Logger,
  LogLevel,
  References,
  Schema,
} from "effect";
import type { Origin, RegisteredRun, RunRef } from "@pe/agent-contracts";

/** A run refuses this command: no run, an ended run, or a run a person stopped. */
class RunRefused extends Schema.TaggedError<RunRefused>()("RunRefused", {
  code: Schema.Literals(["run.none", "run.closed", "run.stopped"]),
  message: Schema.String,
}) {}

const refused = (code: RunRefused["code"], message: string) =>
  new RunRefused({ code, message: `${code}: ${message}` });

type BrowserGrant = { readonly handoff?: string };
export const LocalBrowserSend = Context.Reference<BrowserGrant | undefined>("pe/LocalBrowserSend", {
  defaultValue: () => undefined,
});

type Run = {
  ref: RunRef;
  root: RunRef;
  ancestors: readonly RunRef[];
  state: RegisteredRun;
  browser?: BrowserGrant;
};
type CloseReason = "completed" | "failed" | "stopped" | "restart";

const key = (run: RunRef) => JSON.stringify([run.thread, run.turn, run.attempt]);
const makeRunRegistry = Effect.gen(function* () {
  const clock = yield* Clock.clockWith(Effect.succeed);
  const fiber = yield* Effect.withFiber(Effect.succeed);
  const loggers = yield* Logger.CurrentLoggers;
  const minimumLogLevel = yield* References.MinimumLogLevel;
  const nowIso = () => DateTime.formatIso(DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()));
  const runs = new Map<string, Run>();
  const stopped = new Set<string>();
  const localMessages = new Map<string, BrowserGrant>();
  const listeners = new Set<() => void>();

  /** Synchronous state needs no Effect runner; subscribers use the owning scope's logger. */
  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        if (LogLevel.isGreaterThan(minimumLogLevel, "Warn")) continue;
        for (const logger of loggers)
          logger.log({
            message: [`run notification failed: ${String(error)}`],
            logLevel: "Warn",
            cause: Cause.empty,
            fiber,
            date: new Date(clock.currentTimeMillisUnsafe()),
          });
      }
    }
  };

  const ownRun = (ref: RunRef, root: RunRef) => {
    const own = runs.get(key(ref));
    return own && key(own.root) === key(root) ? own : undefined;
  };
  const isStopped = (ref: RunRef, ancestors: readonly RunRef[] = []) =>
    stopped.has(key(ref)) || ancestors.some((ancestor) => stopped.has(key(ancestor)));
  const isOpen = ({ run, root }: Origin) => {
    if (!run || !root) return false;
    const own = ownRun(run, root);
    return own?.state.state === "open" && !isStopped(run, own.ancestors);
  };
  const assertOpen = (origin: Origin) => {
    if (!origin.run || !origin.root)
      throw refused(
        "run.none",
        "this Pea process has no immutable turn context; invoke from a running Pea turn",
      );
    if (!isOpen(origin))
      throw refused(
        "run.closed",
        "this turn has ended; submit a new command from the current turn",
      );
  };

  const register = (ref: RunRef, ancestors: readonly RunRef[] = [], messageId?: string) => {
    if (runs.has(key(ref)) || isStopped(ref, ancestors)) return false;
    let browser: BrowserGrant | undefined;
    if (!ancestors.length && messageId) {
      const message = key({ thread: ref.thread, turn: messageId });
      browser = localMessages.get(message);
      localMessages.delete(message);
    }
    runs.set(key(ref), {
      ref,
      root: ancestors.at(-1) ?? ref,
      ancestors,
      state: { state: "open" },
      browser,
    });
    notify();
    return true;
  };

  const close = (ref: RunRef, reason: CloseReason) => {
    const run = runs.get(key(ref));
    if (!run || run.state.state === "closed") return;
    run.state = { state: "closed", reason, at: nowIso() };
    notify();
  };

  const closeAll = () => {
    for (const run of [...runs.values()]) close(run.ref, "restart");
  };

  yield* Effect.addFinalizer(() => Effect.sync(closeAll));

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    register,
    allowBrowserMessage: (thread: string, messageId: string, grant: BrowserGrant) => {
      localMessages.set(key({ thread, turn: messageId }), grant);
      const oldest = localMessages.keys().next();
      if (localMessages.size > 2048 && !oldest.done) localMessages.delete(oldest.value);
    },
    revokeBrowserMessage: (thread: string, messageId: string) =>
      localMessages.delete(key({ thread, turn: messageId })),
    browserGrant: (origin: Origin) =>
      origin.run && origin.root && isOpen(origin)
        ? ownRun(origin.run, origin.root)?.browser
        : undefined,
    isStopped,
    isOpen,
    assertOpen,
    close,
    /** Explicit Stop or deletion also ends work that outlived a normally completed turn. */
    stop: (ref: RunRef) => {
      const id = key(ref);
      if (!stopped.has(id)) {
        stopped.add(id);
        notify();
      }
    },
    /** A command already admitted keeps going after its turn completes; any other close ends it. */
    checkpoint: (origin: Origin) => {
      if (origin.caller.kind !== "pea") return;
      if (!origin.run || !origin.root) throw refused("run.none", "command has no causal run");
      const own = ownRun(origin.run, origin.root);
      if (!own)
        throw refused(
          "run.closed",
          "host restarted; this command's run ended, so submit it as a new action",
        );
      if (
        isStopped(origin.run, own.ancestors) ||
        (own.state.state === "closed" && own.state.reason !== "completed")
      )
        throw refused("run.stopped", "The turn or an ancestor was stopped");
    },
    closeAll,
  };
});

/**
 * The run registry (ADR 0038). A run is a turn's causal identity: a Pea command needs an open run
 * to start, and a Stop, a failed turn or a host restart ends the commands of its run. Nothing here
 * asks a person and nothing waits. The guarded acts return "held" at their own doors
 * (`guards.ts`). Runs live in memory only, so a host restart closes every one.
 * Operations are synchronous so admission and Stop take effect before the caller continues.
 */
export class RunRegistry extends Context.Service<
  RunRegistry,
  Effect.Success<typeof makeRunRegistry>
>()("pe/RunRegistry") {
  static readonly layer = Layer.effect(RunRegistry, makeRunRegistry);
}
