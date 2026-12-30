import type { Caller, RefusalCode } from "@pe/host-contracts/agent";
import type { AgentRunRef, RunLifecycle } from "../ports.ts";
import { Refused } from "../services.ts";

type Ended = Extract<RunLifecycle, { type: "ended" }>["reason"];
interface Run {
  readonly ancestors: ReadonlyArray<AgentRunRef>;
  ended: Ended | null;
}
export type Moment = "admit" | "continue";

export const runKey = (run: AgentRunRef) => `${run.thread}:${run.turn}`;

export const agentOf = (caller: Caller) => {
  const actor = caller.kind === "page" ? caller.initiator : caller;
  return actor.kind === "pea" ? actor : null;
};

export function makeRunBook() {
  const runs = new Map<string, Run>();
  const stopped = new Set<string>();
  const refuse = (problem: RefusalCode, message: string, status = 409) =>
    new Refused({ next: { kind: "again" }, problem, message, status });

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
    family(run: AgentRunRef): ReadonlySet<string> {
      const root = runKey(run);
      const keys = new Set([root]);
      for (const [key, own] of runs)
        if (own.ancestors.some((ancestor) => runKey(ancestor) === root)) keys.add(key);
      return keys;
    },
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
