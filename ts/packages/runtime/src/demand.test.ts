import { expect, test } from "vite-plus/test";
import { Demand, flight, inputClock } from "./index.ts";

/** Deterministic xorshift: the same seed walks the same interleavings. */
const random = (seed: number) => () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 2 ** 32;
};
const gated = () => {
  let resolve = () => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("two subscribers share one flight and the last release aborts the read signal", async () => {
  for (let seed = 1; seed <= 50; seed++) {
    const next = random(seed);
    let runs = 0;
    let signal: AbortSignal | undefined;
    const shared = flight(async (s) => {
      runs++;
      signal = s;
      await new Promise<void>((resolve) => s.addEventListener("abort", () => resolve()));
      return "done";
    });
    const leases = Array.from({ length: 2 + Math.floor(next() * 4) }, () => shared.join());
    await tick();
    expect(runs).toBe(1);
    // Release in a seeded order, each twice: idempotent, and only the last one aborts.
    const order = leases.map((lease) => ({ lease, at: next() })).sort((a, b) => a.at - b.at);
    for (const [index, { lease }] of order.entries()) {
      lease.release();
      lease.release();
      expect(signal?.aborted).toBe(index === order.length - 1);
    }
    expect(() => shared.join()).toThrow("Read owner is stopped or settling");
    await shared.result;
  }
});

test("a settled flight refuses joins and a late release aborts nothing", async () => {
  let signal: AbortSignal | undefined;
  const shared = flight(async (s) => {
    signal = s;
    return 1;
  });
  const lease = shared.join();
  await shared.result;
  await tick();
  lease.release();
  expect(signal?.aborted).toBe(false);
  expect(() => shared.join()).toThrow();
});

test("a notify during a read reruns it and delivers only the settled result", async () => {
  for (let seed = 1; seed <= 50; seed++) {
    const next = random(seed);
    const demand = new Demand();
    let notify = () => {};
    let reads = 0;
    let gate = gated();
    const seen: unknown[] = [];
    const extra = 1 + Math.floor(next() * 3);
    const stop = demand.observe(
      "key",
      async () => {
        const n = ++reads;
        if (n <= extra) await gate.promise;
        return n;
      },
      (changed) => {
        notify = changed;
        return () => {};
      },
      (value) => seen.push(value),
    );
    // Each notify lands mid-read; that acquisition is discarded and the read runs again.
    for (let i = 0; i < extra; i++) {
      await tick();
      notify();
      const open = gate;
      gate = gated();
      open.resolve();
    }
    gate.resolve();
    await tick();
    await tick();
    expect(reads).toBe(extra + 1);
    expect(seen).toEqual([{ value: extra + 1 }]);
    stop();
  }
});

test("two observers of one key share a cell; the last to leave aborts and unsubscribes", async () => {
  const demand = new Demand();
  let signal: AbortSignal | undefined;
  let subscribed = 0;
  const observe = () =>
    demand.observe(
      "key",
      async (s) => {
        signal = s;
        return 1;
      },
      () => {
        subscribed++;
        return () => subscribed--;
      },
      () => {},
    );
  const one = observe(),
    two = observe();
  await tick();
  expect(subscribed).toBe(1);
  one();
  expect(signal?.aborted).toBe(false);
  two();
  expect(signal?.aborted).toBe(true);
  expect(subscribed).toBe(0);
});

test("an input clock moves its revision only on actionable change and its sample every time", () => {
  for (let seed = 1; seed <= 50; seed++) {
    const next = random(seed);
    const stamp = inputClock((value: { key: number; at: number }) => String(value.key));
    let key = 0,
      revisions = 0,
      last = stamp({ key, at: 0 });
    for (let at = 1; at <= 40; at++) {
      const actionable = next() < 0.3;
      if (actionable) key++;
      const clock = stamp({ key, at });
      expect(clock.sample).toBe(last.sample + 1);
      expect(clock.revision - last.revision).toBe(actionable ? 1 : 0);
      if (actionable) revisions++;
      last = clock;
    }
    expect(last.revision).toBe(revisions + 1);
  }
});

test("one callback attached twice keeps its other attachment after one release", async () => {
  const demand = new Demand();
  let notify = () => {};
  let reads = 0;
  const seen: unknown[] = [];
  const listener = (value: unknown) => seen.push(value);
  const observe = () =>
    demand.observe(
      "key",
      async () => ++reads,
      (changed) => {
        notify = changed;
        return () => {};
      },
      listener,
    );
  const first = observe();
  const second = observe();
  await tick();
  first();
  // Releasing the same handle again is a no-op: it cannot take the other attachment down.
  first();
  seen.length = 0;
  notify();
  await tick();
  expect(seen).toEqual([{ value: reads }]);
  second();
  second();
  seen.length = 0;
  notify();
  await tick();
  expect(seen).toEqual([]);
});
