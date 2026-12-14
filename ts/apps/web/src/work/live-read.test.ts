import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  bindWork,
  documentKeySchema,
  feedDep,
  workKey,
  type FeedDep,
} from "@pe/host-contracts/agent";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { createResourceStore } from "#/host/environment-state";
import { FeedClient } from "./feed";
import { createLiveRead } from "./live-read";
import { openWork } from "./use-work";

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
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

const shellTransfer = (sequence: number) => ({
  kind: "full" as const,
  sequence,
  frames: [
    {
      domain: "Places" as const,
      basis: { incarnation: 1, epoch: 1, rev: sequence },
      outcome: { kind: "success" as const, value: { places: [] } },
    },
  ],
});

describe("createLiveRead", () => {
  test("waits for feed.ready(), invalidates strictly by staleUnder(seq, deps), and aborts inflight on stop", async () => {
    const { client, current } = makeFeed();
    const depA = feedDep.work("duct-systems@doc:a");
    const depB = feedDep.work("duct-systems@doc:b");
    const calls: AbortSignal[] = [];
    const pendingThird = deferred<{
      state: { status: string; value?: number };
      seq: number;
      deps: readonly FeedDep[];
    }>();
    let count = 0;

    const engine = createLiveRead<{ status: string; value?: number }>({
      initial: { status: "loading" },
      source: client,
      onStart: (s) => (s.status === "loading" ? undefined : { ...s, status: "loading" }),
      onReloading: (s) => ({ ...s, status: "loading" }),
      async load(signal) {
        calls.push(signal);
        const n = ++count;
        if (n === 3) return pendingThird.promise;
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

    // Matching dep with seq <= held.seq (10) delivered in ascending order does not trigger reload.
    current().emit("fact", {
      seq: 10,
      event: { kind: "work", dep: depA, key: "duct-systems@doc:a", revision: 1 },
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // Unrelated dep with seq > held.seq does not trigger reload.
    current().emit("fact", {
      seq: 11,
      event: { kind: "work", dep: depB, key: "duct-systems@doc:b", revision: 1 },
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // Matching dep with seq > held.seq triggers reload #2 (held.seq -> 20).
    current().emit("fact", {
      seq: 12,
      event: { kind: "work", dep: depA, key: "duct-systems@doc:a", revision: 2 },
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    expect(engine.get()).toEqual({ status: "ready", value: 2 });

    // Start inflight load #3, then stop() while inflight and verify AbortSignal + late resolution ignored.
    let notifiedAfterStop = 0;
    const unsubscribe = engine.subscribe(() => {
      notifiedAfterStop += 1;
    });
    current().emit("fact", {
      seq: 21,
      event: { kind: "work", dep: depA, key: "duct-systems@doc:a", revision: 3 },
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(3);
    expect(calls[2]?.aborted).toBe(false);

    notifiedAfterStop = 0;
    stop();
    expect(calls[2]?.aborted).toBe(true);
    expect(current().closed).toBe(true);

    pendingThird.resolve({ state: { status: "ready", value: 99 }, seq: 30, deps: [depA] });
    await flushMicrotasks();
    expect(notifiedAfterStop).toBe(0);
    expect(engine.get()).toEqual({ status: "loading", value: 2 });
    unsubscribe();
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

describe("openWork real adapter invariants", () => {
  const workSchema = z.object({ note: z.string() });
  const docTarget = documentKeySchema.parse("doc:C:/Projects/WorkTest.rvt");
  const key = bindWork("rooms", docTarget);
  const wKey = workKey(key);
  const dep = feedDep.work(wKey);

  test("suppresses same-revision feed facts after write commit (kills Mutant W2)", async () => {
    const { client: feedClient, current } = makeFeed();
    const applyGate = deferred<Response>();
    let gets = 0;

    const pe = createPeClient("", async (url, init) => {
      if (init?.method === "GET") {
        gets += 1;
        return Response.json({ doc: { note: "v1" }, revision: 1, seq: 10 });
      }
      expect(url).toContain("/apply");
      return applyGate.promise;
    });

    const work = openWork(key, workSchema, { feed: feedClient, client: pe });
    const stop = work.start();
    current().emit("ping", { seq: 1 });
    await flushMicrotasks();
    expect(gets).toBe(1);
    expect(work.get().value).toEqual({ doc: { note: "v1" }, revision: 1, seq: 10 });

    const writing = work.apply([{ path: ["note"], value: "v2" }]);
    await flushMicrotasks();

    // Feed delivers our own write's fact (revision 2) while apply is inflight.
    current().emit("fact", {
      seq: 11,
      event: { kind: "work", dep, key: wKey, revision: 2 },
    });
    await flushMicrotasks();

    applyGate.resolve(Response.json({ ok: true, doc: { note: "v2" }, revision: 2 }));
    const outcome = await writing;
    await flushMicrotasks();

    expect(outcome).toEqual({ ok: true, revision: 2 });
    expect(work.get().value?.revision).toBe(2);
    // Same-revision suppression must prevent a redundant work.get.
    expect(gets).toBe(1);

    stop();
  });

  test("preserves gap when an older GET settles during a write (P-001)", async () => {
    const { client: feedClient, current } = makeFeed();
    const secondGet = deferred<Response>();
    const applyGate = deferred<Response>();
    let gets = 0;

    const pe = createPeClient("", async (_url, init) => {
      if (init?.method === "GET") {
        gets += 1;
        if (gets === 1) return Response.json({ doc: { note: "v1" }, revision: 1, seq: 10 });
        if (gets === 2) return secondGet.promise;
        return Response.json({ doc: { note: "v3-recovered" }, revision: 3, seq: 25 });
      }
      return applyGate.promise;
    });

    const work = openWork(key, workSchema, { feed: feedClient, client: pe });
    const stop = work.start();
    current().emit("ping", { seq: 1 });
    await flushMicrotasks();
    expect(gets).toBe(1);

    // Start GET #2 via an external work fact.
    current().emit("fact", {
      seq: 11,
      event: { kind: "work", dep, key: wKey, revision: 99 },
    });
    await flushMicrotasks();
    expect(gets).toBe(2);

    // Start a write while GET #2 is still inflight, then emit a feed gap.
    const writing = work.apply([{ path: ["note"], value: "v2" }]);
    await flushMicrotasks();
    current().emit("gap", { seq: 20 });
    await flushMicrotasks();

    // Older GET #2 settles while write is still held: must NOT clear gap or start GET #3 yet.
    secondGet.resolve(Response.json({ doc: { note: "v1-old" }, revision: 1, seq: 11 }));
    await flushMicrotasks();
    expect(gets).toBe(2);

    // Write finishes and commits rev 2: retained gap must now trigger recovery GET #3.
    applyGate.resolve(Response.json({ ok: true, doc: { note: "v2" }, revision: 2 }));
    const outcome = await writing;
    await flushMicrotasks();

    expect(outcome).toEqual({ ok: true, revision: 2 });
    expect(gets).toBe(3);
    expect(work.get().value).toEqual({ doc: { note: "v3-recovered" }, revision: 3, seq: 25 });

    stop();
  });

  test("serializes queued writes against expectedRevision and preserves gap across writes 2->1->0 (P-001)", async () => {
    const { client: feedClient, current } = makeFeed();
    const write1Gate = deferred<Response>();
    const write2Gate = deferred<Response>();
    const expectedRevisions: number[] = [];
    let gets = 0;

    const pe = createPeClient("", async (_url, init) => {
      if (init?.method === "GET") {
        gets += 1;
        if (gets === 1) return Response.json({ doc: { note: "v1" }, revision: 1, seq: 10 });
        return Response.json({ doc: { note: "v4-recovered" }, revision: 4, seq: 35 });
      }
      const body = JSON.parse(String(init?.body)) as { expectedRevision: number };
      expectedRevisions.push(body.expectedRevision);
      return expectedRevisions.length === 1 ? write1Gate.promise : write2Gate.promise;
    });

    const work = openWork(key, workSchema, { feed: feedClient, client: pe });
    const stop = work.start();
    current().emit("ping", { seq: 1 });
    await flushMicrotasks();
    expect(gets).toBe(1);

    // Queue two writes concurrently: writes = 2.
    const p1 = work.apply([{ path: ["note"], value: "v2" }]);
    const p2 = work.apply([{ path: ["note"], value: "v3" }]);
    await flushMicrotasks();
    expect(expectedRevisions).toEqual([1]);

    // Gap arrives during write #1.
    current().emit("gap", { seq: 30 });
    await flushMicrotasks();

    // Write #1 finishes (writes 2 -> 1): write #2 starts with expectedRevision 2, gap stays held.
    write1Gate.resolve(Response.json({ ok: true, doc: { note: "v2" }, revision: 2 }));
    expect(await p1).toEqual({ ok: true, revision: 2 });
    await flushMicrotasks();
    expect(expectedRevisions).toEqual([1, 2]);
    expect(gets).toBe(1);

    // Write #2 finishes (writes 1 -> 0): retained gap now triggers recovery GET #2.
    write2Gate.resolve(Response.json({ ok: true, doc: { note: "v3" }, revision: 3 }));
    expect(await p2).toEqual({ ok: true, revision: 3 });
    await flushMicrotasks();
    expect(gets).toBe(2);
    expect(work.get().value).toEqual({ doc: { note: "v4-recovered" }, revision: 4, seq: 35 });

    stop();
  });
});

describe("createResourceStore non-freshness on buffered invalidation (P-002)", () => {
  test("invalidated shell cut emits loading (fresh=false) instead of ready (fresh=true) until replacement settles", async () => {
    const { client: feedClient, current } = makeFeed();
    const shellDep = feedDep.work("shell@host");
    const first = deferred<Response>();
    const second = deferred<Response>();
    let reads = 0;

    const pe = createPeClient("", async () => {
      reads += 1;
      return reads === 1 ? first.promise : second.promise;
    });

    const store = createResourceStore({ source: feedClient, client: pe });
    const observed: Array<{ seq: number | null; fresh: boolean; state: string }> = [];
    const unsubscribe = store.subscribeShellCut((cut, fresh) => {
      observed.push({
        seq: cut?.seq ?? null,
        fresh,
        state: store.getEntry({ kind: "shell" }).engine.get().state,
      });
    });

    current().emit("ping", { seq: 1 });
    await flushMicrotasks();
    expect(reads).toBe(1);

    // Matching fact arrives while shell GET #1 is inflight.
    current().emit("fact", {
      seq: 11,
      event: { kind: "work", dep: shellDep, key: "shell@host", revision: 2 },
    });
    await flushMicrotasks();

    // Resolve GET #1 at seq 10 (< 11): must emit loading / fresh:false with previous cut, NEVER ready / fresh:true.
    first.resolve(
      Response.json({
        value: shellTransfer(10),
        seq: 10,
        deps: [shellDep],
        ranOn: { kind: "live", capturing: false },
        evaluation: "e1",
      }),
    );
    await flushMicrotasks();

    expect(reads).toBe(2);
    expect(observed).toEqual([{ seq: 10, fresh: false, state: "loading" }]);

    // Resolve replacement GET #2 at seq 11: now emits ready / fresh:true.
    second.resolve(
      Response.json({
        value: shellTransfer(11),
        seq: 11,
        deps: [shellDep],
        ranOn: { kind: "live", capturing: false },
        evaluation: "e2",
      }),
    );
    await flushMicrotasks();

    expect(observed).toEqual([
      { seq: 10, fresh: false, state: "loading" },
      { seq: 11, fresh: true, state: "ready" },
    ]);

    unsubscribe();
  });
});
