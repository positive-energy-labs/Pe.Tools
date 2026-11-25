import { emitRuntimeTrace } from "./trace-port.ts";

export type ObligationFailure =
  | { readonly kind: "throw" | "reject"; readonly error: unknown }
  | { readonly kind: "timeout" | "retire" };
type Terminal<T> = ObligationFailure | { readonly kind: "resolve"; readonly value: T };
export type ObligationEvent = "opened" | "waiting" | Terminal<never>["kind"];

/** Retiring settles the observation. The producer may still complete and must reconcile itself. */
export function settleOnce<T>(execute: () => T | PromiseLike<T>, timeoutMs?: number) {
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)
  )
    throw new RangeError("Obligation deadline must be a positive timer interval");

  let state: { readonly kind: "pending" } | Terminal<T> = Object.freeze({ kind: "pending" });
  let resolve!: (terminal: Terminal<T>) => void;
  const result = new Promise<Terminal<T>>((complete) => {
    resolve = complete;
  });
  const trace = (signal: ObligationEvent, emitted = false) =>
    emitRuntimeTrace(obligation, () => ({
      kind: "obligation",
      signal,
      terminal: state.kind,
      emitted,
    }));
  const settle = (terminal: Terminal<T>) => {
    if (state.kind !== "pending") {
      trace(terminal.kind);
      return;
    }
    state = Object.freeze(terminal);
    clearTimeout(deadline);
    resolve(state);
    trace(state.kind, true);
  };
  const obligation = {
    read: () => state,
    result,
    retire: () => settle({ kind: "retire" }),
  };
  const deadline =
    timeoutMs === undefined ? undefined : setTimeout(() => settle({ kind: "timeout" }), timeoutMs);
  queueMicrotask(() => {
    if (state.kind !== "pending") return;
    try {
      const value = execute();
      trace("waiting");
      void Promise.resolve(value).then(
        (resolved) => settle({ kind: "resolve", value: resolved }),
        (error: unknown) => settle({ kind: "reject", error }),
      );
    } catch (error) {
      settle({ kind: "throw", error });
    }
  });
  trace("opened");
  return obligation;
}
