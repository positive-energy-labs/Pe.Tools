import { writeFileSync } from "node:fs";
import { expect, test, vi } from "vite-plus/test";
import {
  basis,
  createBasisRatchet,
  createSetAside,
  derivedNotices,
  setRuntimeTraceSink,
  settleOnce,
  type RuntimeTraceEvent,
} from "../src/index.ts";

function deferred() {
  let resolve!: (value: string) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<string>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("runtime laws retain newer failure, settle once, and project only opted-in notices", async () => {
  const events: RuntimeTraceEvent[] = [];
  const restore = setRuntimeTraceSink((event) => events.push(event));
  vi.useFakeTimers();
  try {
    const ratchet = createBasisRatchet<string, string>();
    expect(ratchet.offer(basis(0, 0, 0), { kind: "success", value: "initial" })).not.toBeNull();
    const old = { incarnation: 1, epoch: 1, rev: 8 };
    const current = basis(1, 2, 0);
    ratchet.offer(old, { kind: "success", value: "old" });
    old.incarnation = 9;
    expect(ratchet.read()?.basis.incarnation).toBe(1);
    expect(ratchet.offer(current, { kind: "failure", error: "unavailable" })).toEqual({
      basis: current,
      kind: "failure",
      error: "unavailable",
    });
    expect(ratchet.offer(basis(1, 1, 9), { kind: "success", value: "late" })).toBeNull();
    expect(ratchet.offer(current, { kind: "success", value: "duplicate" })).toBeNull();
    expect(ratchet.read()?.kind).toBe("failure");
    expect(ratchet.offer(basis(2, 0, 0), { kind: "success", value: "reconnected" })?.kind).toBe(
      "success",
    );

    const thrown = settleOnce(() => {
      throw Error("throw");
    }, 10);
    const rejected = settleOnce(() => Promise.reject(Error("reject")), 10);
    const resolved = settleOnce(() => "done", 10);
    const lateTimeout = deferred();
    const lateRetire = deferred();
    const timedOut = settleOnce(() => lateTimeout.promise, 10);
    const retired = settleOnce(() => lateRetire.promise, 10);
    await Promise.resolve();
    retired.retire();
    retired.retire();
    await vi.advanceTimersByTimeAsync(10);
    resolved.retire();
    lateTimeout.resolve("late success");
    lateRetire.reject(Error("late rejection"));
    await Promise.resolve();
    for (const [obligation, terminal] of [
      [thrown, "throw"],
      [rejected, "reject"],
      [resolved, "resolve"],
      [timedOut, "timeout"],
      [retired, "retire"],
    ] as const) {
      const outcome = await obligation.result;
      expect(outcome.kind).toBe(terminal);
      expect(obligation.read()).toBe(outcome);
    }
    const terminalEvents = events.filter((event) => event.kind === "obligation" && event.emitted);
    expect(terminalEvents).toHaveLength(5);
    expect(new Set(terminalEvents.map(({ source }) => source)).size).toBe(5);

    const incident = createSetAside<string>();
    expect(incident.notices(true)).toEqual([]);
    const first = incident.record("held");
    expect(incident.notices()).toEqual([]);
    expect(incident.record("failed")).toBe(first);
    expect(incident.read()).toBe(first);
    expect(incident.notices(true)).toEqual([{ reason: "held" }]);
    expect(derivedNotices("independent failure")).toEqual([]);
    expect(derivedNotices("independent failure", true)).toEqual(["independent failure"]);
    expect(derivedNotices(null, true)).toEqual([]);
    expect(incident.notices(true)).toEqual([{ reason: "held" }]);
    if (process.env.PE_TLA_CAPTURE)
      writeFileSync(process.env.PE_TLA_CAPTURE, JSON.stringify(events));
  } finally {
    vi.useRealTimers();
    restore();
  }
});

test("a diagnostic sink cannot veto delivery or settlement", async () => {
  const restore = setRuntimeTraceSink(() => {
    throw Error("sink failed");
  });
  try {
    expect(createBasisRatchet().offer(basis(0, 0, 0), { kind: "failure", error: "" })?.kind).toBe(
      "failure",
    );
    expect(await settleOnce(() => 42, 100).result).toEqual({ kind: "resolve", value: 42 });
  } finally {
    restore();
  }
});
