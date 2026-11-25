import { isHistoryMetaRefusalCode, workWriteAckSchema } from "@pe/agent-contracts";
import { settleOnce, type ObligationFailure } from "@pe/runtime/obligation";
import type {
  AcceptedResult,
  Observation,
  WorkWriteOutcome,
} from "../../../../packages/agent-contracts/src/work-journal-door";

const WORK_WRITE_DEADLINE_MS = 30_000;

/** One execution, replayed to observers. Departure releases observation, never the write. */
function observe<A>(
  pending: A,
  execute: () => A | PromiseLike<A>,
  failed: (error: unknown) => A,
  timeoutMs?: number,
): Observation<A> & { readonly result: Promise<A> } {
  const obligation = settleOnce(execute, timeoutMs);
  const project = (terminal: Awaited<typeof obligation.result>) =>
    terminal.kind === "resolve" ? terminal.value : failed(observationError(terminal));
  const result = obligation.result.then(project);
  return {
    result,
    subscribe(deliver, end) {
      const finish = (value: A) => {
        try {
          deliver(value);
        } finally {
          end();
        }
      };
      const current = obligation.read();
      if (current.kind !== "pending") {
        finish(project(current));
        return () => {};
      }
      deliver(pending);
      let listener: ((value: A) => void) | undefined = finish;
      void result
        .then((value) => listener?.(value))
        .catch((error: unknown) => {
          console.error("Work observer failed", error);
        });
      return () => {
        listener = undefined;
      };
    },
  };
}

function observationError(failure: ObligationFailure): unknown {
  if ("error" in failure) return failure.error;
  return failure.kind === "timeout"
    ? new Error("Host response timed out. The outcome is unknown")
    : new Error("Observation retired. The outcome is unknown");
}

function errorText(error: unknown): string {
  try {
    return String(error);
  } catch {
    return "Host response failed. The outcome is unknown";
  }
}

export const observeWorkWrite = (execute: () => WorkWriteOutcome | PromiseLike<WorkWriteOutcome>) =>
  observe<WorkWriteOutcome>({ kind: "pending" }, execute, failedWrite, WORK_WRITE_DEADLINE_MS);

// The host journal owns command completion. A local deadline would drop a late receipt.
export const observeJournalResult = (execute: () => AcceptedResult | PromiseLike<AcceptedResult>) =>
  observe<AcceptedResult>({ kind: "pending" }, execute, (error) => ({
    kind: "rejected",
    failure: "unavailable",
    problem: errorText(error),
  }));

export function workOutcome(
  result: import("@pe/agent-contracts").RouteStateWriteResult,
): WorkWriteOutcome {
  if (result.ok) return { kind: "accepted", ack: workWriteAckSchema.parse(result.write) };
  const refusal =
    "agentHint" in result ? { ...result, error: result.agentHint, hint: result.agentHint } : result;
  if (refusal.code === "stale_revision") {
    if (refusal.revision === undefined) throw Error("Stale Work refusal omitted current revision");
    return {
      kind: "refused",
      refusal: {
        kind: "refused",
        code: "stale_revision",
        error: refusal.error,
        hint: refusal.hint,
        revision: refusal.revision,
      },
    };
  }
  if (isHistoryMetaRefusalCode(refusal.code))
    return {
      kind: "refused",
      refusal: { kind: "refused", code: refusal.code, error: refusal.error, hint: refusal.hint },
    };
  return { kind: "refused", refusal: { ...refusal, code: undefined } };
}
const failedWrite = (error: unknown): WorkWriteOutcome => ({
  kind: "refused",
  refusal: {
    kind: "error",
    error: errorText(error),
    hint: "Reconcile Work before retrying",
  },
});

export function settleWork(
  write: Observation<WorkWriteOutcome> | { kind: "refused"; reason: "describe-threw" },
): Promise<WorkWriteOutcome> {
  if ("kind" in write)
    return Promise.resolve({
      kind: "refused",
      refusal: {
        kind: "error",
        error: "Could not name this edit",
        hint: "Retry the current input",
      },
    });
  return new Promise((resolve) => {
    write.subscribe(
      (value) => {
        if (value.kind !== "pending") resolve(value);
      },
      () => resolve(failedWrite("Work observation ended before the host confirmed the outcome")),
    );
  });
}
