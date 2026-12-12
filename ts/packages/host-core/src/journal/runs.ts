/**
 * The live run book behind `RunRegistry` (ADR 0038). Runs live in memory only: a host restart
 * closes every run, so a Pea write after a restart is refused until its turn re-opens. Every
 * method is synchronous, so a check and the write it guards share one transaction closure.
 */
import type { Caller } from "@pe/host-contracts/agent";
import type { AgentRunRef, RunLifecycle } from "../ports.ts";
import { Refused } from "../services.ts";

type Ended = Extract<RunLifecycle, { type: "ended" }>["reason"];
interface Run {
  readonly ancestors: ReadonlyArray<AgentRunRef>;
  ended: Ended | null;
}
/** `admit`: a new write needs an open run. `continue`: an admitted command outlives a completed turn. */
export type Moment = "admit" | "continue";

export const runKey = (run: AgentRunRef) => `${run.thread}:${run.turn}`;

/** The agent a call acts for: a Pea caller, or the Pea turn that pressed a Page's pane. */
export const agentOf = (caller: Caller) => {
  const actor = caller.kind === "page" && caller.initiator ? caller.initiator : caller;
  return actor.kind === "pea" ? actor : null;
};

export function makeRunBook() {
  const runs = new Map<string, Run>();
  const stopped = new Set<string>();
  const refuse = (problem: string, message: string, status = 409) =>
    new Refused({ problem, message, status });

  return {
    open(run: AgentRunRef, ancestors: ReadonlyArray<AgentRunRef>, stopRequested: boolean) {
      const key = runKey(run);
      if (!runs.has(key)) runs.set(key, { ancestors, ended: null });
      if (stopRequested) stopped.add(key);
    },
    stop(run: AgentRunRef) {
      stopped.add(runKey(run));
    },
    end(run: AgentRunRef, reason: Ended) {
      const key = runKey(run);
      const own = runs.get(key) ?? { ancestors: [], ended: null };
      own.ended ??= reason;
      runs.set(key, own);
      if (reason === "stopped") stopped.add(key);
    },
    /** The run and every registered run that descends from it. */
    family(run: AgentRunRef): ReadonlySet<string> {
      const root = runKey(run);
      const keys = new Set([root]);
      for (const [key, own] of runs)
        if (own.ancestors.some((ancestor) => runKey(ancestor) === root)) keys.add(key);
      return keys;
    },
    /** Null admits. A non-agent caller always passes; an agent needs its own live run. */
    refusal(caller: Caller, moment: Moment): Refused | null {
      const agent = agentOf(caller);
      if (!agent) return null;
      if (!agent.run)
        return refuse(
          "run.none",
          "This Pea call is not inside a running turn, so it has no run. Send it from a tool call or shell of the current turn.",
          403,
        );
      const key = runKey(agent.run);
      const own = runs.get(key);
      if (!own)
        return refuse(
          "run.closed",
          "This turn is not open on this host (it ended, or the host restarted); submit a new command from the current turn.",
        );
      const lineage = [
        key,
        ...own.ancestors.map(runKey),
        ...(agent.root ? [runKey(agent.root)] : []),
      ];
      if (lineage.some((k) => stopped.has(k)))
        return refuse("run.stopped", "The turn or an ancestor turn was stopped.");
      if (own.ended && (moment === "admit" || own.ended !== "completed"))
        return refuse(
          "run.closed",
          "This turn has ended; submit a new command from the current turn.",
        );
      return null;
    },
  };
}
export type RunBook = ReturnType<typeof makeRunBook>;
