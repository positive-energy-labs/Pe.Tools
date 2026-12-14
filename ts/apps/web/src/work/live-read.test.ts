import { describe, expect, test } from "vite-plus/test";
import { feedDep, staleUnder, type FeedDep, type FeedFact } from "@pe/host-contracts/agent";
import { FeedClient } from "./feed";
import { createLiveRead } from "./live-read";

class InMemoryFeedSource {
  private readonly target = new EventTarget();
  onerror: ((event: Event) => unknown) | null = null;
  closed = false;

  addEventListener: EventSource["addEventListener"] = (
    type: string,
    listener: EventListenerOrEventListenerObject | ((event: MessageEvent) => unknown),
    options?: boolean | AddEventListenerOptions,
  ) => {
    this.target.addEventListener(type, listener as EventListenerOrEventListenerObject, options);
  };

  emit(type: "ping" | "gap" | "fact", payload: unknown) {
    this.target.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload) }));
  }

  close() {
    this.closed = true;
  }
}

function makeFeed() {
  const sources: InMemoryFeedSource[] = [];
  const client = new FeedClient(
    () => {
      const source = new InMemoryFeedSource();
      sources.push(source);
      return source;
    },
    () => 10,
  );
  return {
    client,
    current: () => {
      const source = sources.at(-1);
      if (!source) throw new Error("Feed did not connect");
      return source;
    },
    sources,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

describe("createLiveRead", () => {
  test("waits for feed.ready(), invalidates strictly by staleUnder(seq, deps), and aborts on stop", async () => {
    const { client, current } = makeFeed();
    const depA = feedDep.work("duct-systems@doc:a");
    const depB = feedDep.work("duct-systems@doc:b");
    const calls: AbortSignal[] = [];
    let count = 0;

    const engine = createLiveRead<{ status: string; value?: number }>({
      initial: { status: "loading" },
      source: client,
      onStart: (s) => (s.status === "loading" ? undefined : { ...s, status: "loading" }),
      onReloading: (s) => ({ ...s, status: "loading" }),
      async load(signal) {
        calls.push(signal);
        const n = ++count;
        return {
          state: { status: "ready", value: n },
          seq: n * 10,
          deps: [depA],
        };
      },
    });

    const stop = engine.start();
    await flushMicrotasks();
    // Waiting on feed.ready() before first ping.
    expect(calls).toHaveLength(0);

    current().emit("ping", { seq: 5 });
    await flushMicrotasks();
    expect(calls).toHaveLength(1);
    expect(engine.get()).toEqual({ status: "ready", value: 1 });

    // Unrelated dep does not trigger reload.
    current().emit("fact", {
      seq: 11,
      event: { kind: "work", dep: depB, key: "duct-systems@doc:b", revision: 1 },
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // Matching dep with seq <= held.seq (10) does not trigger reload.
    current().emit("fact", {
      seq: 10,
      event: { kind: "work", dep: depA, key: "duct-systems@doc:a", revision: 1 },
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // Matching dep with seq > held.seq triggers reload.
    current().emit("fact", {
      seq: 12,
      event: { kind: "work", dep: depA, key: "duct-systems@doc:a", revision: 2 },
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    expect(engine.get()).toEqual({ status: "ready", value: 2 });

    stop();
    expect(current().closed).toBe(true);
  });

  test("buffers arrived facts and gaps while inflight and reloads once settled", async () => {
    const { client, current } = makeFeed();
    const dep = feedDep.work("fans@doc:a");
    const first = deferred<{ state: { n: number }; seq: number; deps: readonly FeedDep[] }>();
    let loads = 0;

    const engine = createLiveRead<{ n: number; loading?: boolean }>({
      initial: { n: 0, loading: true },
      source: client,
      onReloading: (s) => ({ ...s, loading: true }),
      async load() {
        loads += 1;
        if (loads === 1) return first.promise;
        return { state: { n: loads, loading: false }, seq: 20, deps: [dep] };
      },
    });

    const stop = engine.start();
    current().emit("ping", { seq: 1 });
    await flushMicrotasks();
    expect(loads).toBe(1);

    // Matching fact arrives while load #1 is still inflight.
    current().emit("fact", {
      seq: 15,
      event: { kind: "work", dep, key: "fans@doc:a", revision: 2 },
    });
    await flushMicrotasks();
    expect(loads).toBe(1);

    // Load #1 settles at seq 10 (< 15), so buffered fact triggers immediate reload #2.
    first.resolve({ state: { n: 1 }, seq: 10, deps: [dep] });
    await flushMicrotasks();
    expect(loads).toBe(2);
    expect(engine.get()).toEqual({ n: 2, loading: false });

    // Gap triggers reload #3.
    current().emit("gap", { seq: 30 });
    await flushMicrotasks();
    expect(loads).toBe(3);
    expect(engine.get()).toEqual({ n: 3, loading: false });

    stop();
  });

  test("recovers from a failed first read when a later fact advances seq", async () => {
    const { client, current } = makeFeed();
    const dep = feedDep.work("settings@doc:a");
    let attempt = 0;

    const engine = createLiveRead<{ ok: boolean; value?: string }>({
      initial: { ok: false },
      source: client,
      async load() {
        attempt += 1;
        if (attempt === 1) return { state: { ok: false }, failed: true };
        return { state: { ok: true, value: "recovered" }, seq: 8, deps: [dep] };
      },
    });

    const stop = engine.start();
    current().emit("ping", { seq: 3 });
    await flushMicrotasks();
    expect(attempt).toBe(1);
    expect(engine.get()).toEqual({ ok: false });

    // Fact with seq > failedAtSeq (3) recovers even before deps were known.
    current().emit("fact", {
      seq: 4,
      event: { kind: "work", dep: feedDep.work("other@doc:b"), key: "other@doc:b", revision: 1 },
    });
    await flushMicrotasks();
    expect(attempt).toBe(2);
    expect(engine.get()).toEqual({ ok: true, value: "recovered" });

    // After recovery, unrelated deps no longer trigger reload.
    current().emit("fact", {
      seq: 9,
      event: { kind: "work", dep: feedDep.work("other@doc:b"), key: "other@doc:b", revision: 2 },
    });
    await flushMicrotasks();
    expect(attempt).toBe(2);

    stop();
  });

  test("supports held writes, same-revision suppression on commit, and gap recovery on flush", async () => {
    const { client, current } = makeFeed();
    const dep = feedDep.work("rooms@doc:a");
    const deps = [dep];
    let held = false;
    let loads = 0;

    const engine = createLiveRead<{ rev: number; seq: number; loading: boolean }>({
      initial: { rev: 0, seq: -1, loading: true },
      source: client,
      isHeld: () => held,
      isStale: (fact: FeedFact, state) =>
        staleUnder({ seq: state.seq, deps }, fact) &&
        (fact.event.kind !== "work" || fact.event.revision !== state.rev),
      onReloading: (s) => ({ ...s, loading: true }),
      async load() {
        loads += 1;
        return {
          state: { rev: loads, seq: loads * 10, loading: false },
          seq: loads * 10,
          deps,
        };
      },
    });

    const stop = engine.start();
    current().emit("ping", { seq: 1 });
    await flushMicrotasks();
    expect(loads).toBe(1);
    expect(engine.get()).toEqual({ rev: 1, seq: 10, loading: false });

    // Begin serialized write: feed emits our own revision 2 while held.
    held = true;
    current().emit("fact", {
      seq: 11,
      event: { kind: "work", dep, key: "rooms@doc:a", revision: 2 },
    });
    await flushMicrotasks();
    expect(loads).toBe(1);

    // Commit revision 2: same-revision suppression avoids redundant reload.
    held = false;
    engine.commit({ rev: 2, seq: 10, loading: false });
    await flushMicrotasks();
    expect(loads).toBe(1);
    expect(engine.get()).toEqual({ rev: 2, seq: 10, loading: false });

    // Begin second write that fails while a gap occurs: flush triggers reload.
    held = true;
    current().emit("gap", { seq: 25 });
    await flushMicrotasks();
    expect(loads).toBe(1);

    held = false;
    engine.flush();
    await flushMicrotasks();
    expect(loads).toBe(2);

    stop();
  });

  test("ignores late settlement from aborted reloads", async () => {
    const { client, current } = makeFeed();
    const dep = feedDep.work("pods@doc:a");
    const first = deferred<{ state: { tag: string }; seq: number; deps: readonly FeedDep[] }>();
    const signals: AbortSignal[] = [];
    let calls = 0;

    const engine = createLiveRead<{ tag: string }>({
      initial: { tag: "init" },
      source: client,
      async load(signal) {
        signals.push(signal);
        calls += 1;
        if (calls === 1) return first.promise;
        return { state: { tag: "second" }, seq: 2, deps: [dep] };
      },
    });

    const stop = engine.start();
    current().emit("ping", { seq: 1 });
    await flushMicrotasks();
    expect(calls).toBe(1);

    engine.reload();
    expect(signals[0]?.aborted).toBe(true);
    await flushMicrotasks();
    expect(engine.get()).toEqual({ tag: "second" });

    // Late resolution of aborted load #1 must not overwrite load #2.
    first.resolve({ state: { tag: "stale-first" }, seq: 1, deps: [dep] });
    await flushMicrotasks();
    expect(engine.get()).toEqual({ tag: "second" });

    stop();
  });
});
