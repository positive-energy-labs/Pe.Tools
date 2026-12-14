import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  bindWork,
  documentKeySchema,
  feedDep,
  staleUnder,
  workKey,
  type FeedDep,
  type FeedFact,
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

const flush = async () => {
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

interface SimpleState {
  readonly status: "loading" | "ready" | "error";
  readonly value?: number;
  readonly seq?: number;
  readonly deps: readonly FeedDep[];
  readonly failedAtSeq: number | null;
}

const simpleStale = (s: SimpleState, fact: FeedFact): boolean =>
  s.seq !== undefined
    ? staleUnder({ seq: s.seq, deps: s.deps }, fact)
    : s.failedAtSeq !== null && fact.seq > s.failedAtSeq;

const simpleProject = (s: SimpleState, loading: boolean): SimpleState =>
  loading ? (s.status === "loading" ? s : { ...s, status: "loading" }) : s;

describe("createLiveRead", () => {
  test("waits for feed.ready(), invalidates strictly by staleUnder(seq, deps), and aborts inflight on stop", async () => {
    const { client, current } = makeFeed();
    const depA = feedDep.work("duct-systems@doc:a");
    const depB = feedDep.work("duct-systems@doc:b");
    const calls: AbortSignal[] = [];
    const pendingThird = deferred<SimpleState>();
    let count = 0;

    const engine = createLiveRead<SimpleState>({
      initial: { status: "loading", deps: [], failedAtSeq: null },
      source: client,
      isStale: simpleStale,
      project: simpleProject,
      async fetch(signal) {
        calls.push(signal);
        const n = ++count;
        if (n === 3) return pendingThird.promise;
        return { status: "ready", value: n, seq: n * 10, deps: [depA], failedAtSeq: null };
      },
    });

    const stop = engine.start();
    await flush();
    expect(calls).toHaveLength(0);

    current().emit("ping", { seq: 5 });
    await flush();
    expect(calls).toHaveLength(1);
    expect(engine.get().value).toBe(1);

    // Matching dep with seq <= held.seq (10) delivered in ascending order does not trigger reload.
    current().emit("fact", {
      seq: 10,
      event: { kind: "work", dep: depA, key: "duct-systems@doc:a", revision: 1 },
    });
    await flush();
    expect(calls).toHaveLength(1);

    // Unrelated dep with seq > held.seq does not trigger reload.
    current().emit("fact", {
      seq: 11,
      event: { kind: "work", dep: depB, key: "duct-systems@doc:b", revision: 1 },
    });
    await flush();
    expect(calls).toHaveLength(1);

    // Matching dep with seq > held.seq triggers reload #2 (held.seq -> 20).
    current().emit("fact", {
      seq: 12,
      event: { kind: "work", dep: depA, key: "duct-systems@doc:a", revision: 2 },
    });
    await flush();
    expect(calls).toHaveLength(2);
    expect(engine.get().value).toBe(2);

    // Start inflight load #3, then stop() while inflight and verify AbortSignal + late resolution ignored.
    let notifiedAfterStop = 0;
    const unsubscribe = engine.subscribe(() => {
      notifiedAfterStop += 1;
    });
    current().emit("fact", {
      seq: 21,
      event: { kind: "work", dep: depA, key: "duct-systems@doc:a", revision: 3 },
    });
    await flush();
    expect(calls).toHaveLength(3);
    expect(calls[2]?.aborted).toBe(false);

    notifiedAfterStop = 0;
    stop();
    expect(calls[2]?.aborted).toBe(true);
    expect(current().closed).toBe(true);

    pendingThird.resolve({
      status: "ready",
      value: 99,
      seq: 30,
      deps: [depA],
      failedAtSeq: null,
    });
    await flush();
    expect(notifiedAfterStop).toBe(0);
    expect(engine.get().status).toBe("loading");
    expect(engine.get().value).toBe(2);
    unsubscribe();
  });

  test("buffers arrived facts and gaps while inflight and reloads once settled", async () => {
    const { client, current } = makeFeed();
    const dep = feedDep.work("fans@doc:a");
    const first = deferred<SimpleState>();
    let loads = 0;

    const engine = createLiveRead<SimpleState>({
      initial: { status: "loading", deps: [], failedAtSeq: null },
      source: client,
      isStale: simpleStale,
      project: simpleProject,
      async fetch() {
        loads += 1;
        if (loads === 1) return first.promise;
        return { status: "ready", value: loads, seq: 20, deps: [dep], failedAtSeq: null };
      },
    });

    const stop = engine.start();
    current().emit("ping", { seq: 1 });
    await flush();
    expect(loads).toBe(1);

    current().emit("fact", {
      seq: 15,
      event: { kind: "work", dep, key: "fans@doc:a", revision: 2 },
    });
    await flush();
    expect(loads).toBe(1);

    first.resolve({ status: "ready", value: 1, seq: 10, deps: [dep], failedAtSeq: null });
    await flush();
    expect(loads).toBe(2);
    expect(engine.get().status).toBe("ready");
    expect(engine.get().value).toBe(2);

    current().emit("gap", { seq: 30 });
    await flush();
    expect(loads).toBe(3);
    expect(engine.get().value).toBe(3);

    stop();
  });

  test("recovers from a failed first read when a later fact advances seq", async () => {
    const { client, current } = makeFeed();
    const dep = feedDep.work("settings@doc:a");
    let attempt = 0;

    const engine = createLiveRead<SimpleState>({
      initial: { status: "loading", deps: [], failedAtSeq: null },
      source: client,
      isStale: simpleStale,
      project: simpleProject,
      async fetch(_signal, startedSeq, held) {
        attempt += 1;
        if (attempt === 1) return { ...held, status: "error", failedAtSeq: startedSeq };
        return { status: "ready", value: 42, seq: 8, deps: [dep], failedAtSeq: null };
      },
    });

    const stop = engine.start();
    current().emit("ping", { seq: 3 });
    await flush();
    expect(attempt).toBe(1);
    expect(engine.get().status).toBe("error");

    current().emit("fact", {
      seq: 4,
      event: { kind: "work", dep: feedDep.work("other@doc:b"), key: "other@doc:b", revision: 1 },
    });
    await flush();
    expect(attempt).toBe(2);
    expect(engine.get().status).toBe("ready");
    expect(engine.get().value).toBe(42);

    current().emit("fact", {
      seq: 9,
      event: { kind: "work", dep: feedDep.work("other@doc:b"), key: "other@doc:b", revision: 2 },
    });
    await flush();
    expect(attempt).toBe(2);

    stop();
  });

  test("ignores late settlement from aborted refresh", async () => {
    const { client, current } = makeFeed();
    const dep = feedDep.work("pods@doc:a");
    const first = deferred<SimpleState>();
    const signals: AbortSignal[] = [];
    let calls = 0;

    const engine = createLiveRead<SimpleState>({
      initial: { status: "loading", deps: [], failedAtSeq: null },
      source: client,
      isStale: simpleStale,
      project: simpleProject,
      async fetch(signal) {
        signals.push(signal);
        calls += 1;
        if (calls === 1) return first.promise;
        return { status: "ready", value: 2, seq: 2, deps: [dep], failedAtSeq: null };
      },
    });

    const stop = engine.start();
    current().emit("ping", { seq: 1 });
    await flush();
    expect(calls).toBe(1);

    engine.refresh();
    expect(signals[0]?.aborted).toBe(true);
    await flush();
    expect(engine.get().value).toBe(2);

    first.resolve({ status: "ready", value: 1, seq: 1, deps: [dep], failedAtSeq: null });
    await flush();
    expect(engine.get().value).toBe(2);

    stop();
  });

  test("Test 1b (Held Overlap & Nested Holds): late GET #1 discarded, commit keeps loading while held, release runs 1 recovery GET #2", async () => {
    const { client, current } = makeFeed();
    const dep = feedDep.work("rooms@doc:nested");
    const get1 = deferred<{ rev: number; seq: number; loading: boolean }>();
    const get2 = deferred<{ rev: number; seq: number; loading: boolean }>();
    const signals: AbortSignal[] = [];
    let gets = 0;

    const engine = createLiveRead<{ rev: number; seq: number; loading: boolean }>({
      initial: { rev: 0, seq: -1, loading: true },
      source: client,
      isStale: (s, fact) =>
        staleUnder({ seq: s.seq, deps: [dep] }, fact) &&
        (fact.event.kind !== "work" || fact.event.revision !== s.rev),
      project: (s, loading) => (s.loading === loading ? s : { ...s, loading }),
      async fetch(signal) {
        signals.push(signal);
        gets += 1;
        return gets === 1 ? get1.promise : get2.promise;
      },
    });

    const stop = engine.start();
    current().emit("ping", { seq: 1 });
    await flush();
    expect(gets).toBe(1);

    // Nested holds A and B abort GET #1 while keeping debt.
    const releaseA = engine.hold();
    const releaseB = engine.hold();
    expect(signals[0]?.aborted).toBe(true);

    // Gap arrives while held.
    current().emit("gap", { seq: 15 });
    await flush();
    expect(gets).toBe(1);

    // Late GET #1 settles after hold aborted it -> completely discarded.
    get1.resolve({ rev: 1, seq: 5, loading: false });
    await flush();
    expect(engine.get().rev).toBe(0);
    expect(gets).toBe(1);

    // Hold A commits rev 2 and releases, but hold B is still active -> loading:true, 0 recovery GETs yet.
    engine.commit({ rev: 2, seq: 5, loading: false });
    releaseA();
    await flush();
    expect(engine.get()).toEqual({ rev: 2, seq: 5, loading: true });
    expect(gets).toBe(1);

    // Releasing final hold B launches exactly 1 recovery GET #2.
    releaseB();
    await flush();
    expect(gets).toBe(2);
    expect(engine.get().loading).toBe(true);

    get2.resolve({ rev: 3, seq: 20, loading: false });
    await flush();
    expect(engine.get()).toEqual({ rev: 3, seq: 20, loading: false });
    expect(gets).toBe(2);

    stop();
  });

  test("Test 2 (Aborted Recovery Keeps Gap — Symptom 3): hold B aborts recovery GET #2, debt survives to GET #3, gap during GET #3 schedules GET #4", async () => {
    const { client, current } = makeFeed();
    const dep = feedDep.work("rooms@doc:aborted-recovery");
    const get2 = deferred<{ rev: number; seq: number; loading: boolean }>();
    const get3 = deferred<{ rev: number; seq: number; loading: boolean }>();
    const get4 = deferred<{ rev: number; seq: number; loading: boolean }>();
    const signals: AbortSignal[] = [];
    let gets = 0;

    const engine = createLiveRead<{ rev: number; seq: number; loading: boolean }>({
      initial: { rev: 0, seq: -1, loading: true },
      source: client,
      isStale: (s, fact) =>
        staleUnder({ seq: s.seq, deps: [dep] }, fact) &&
        (fact.event.kind !== "work" || fact.event.revision !== s.rev),
      project: (s, loading) => (s.loading === loading ? s : { ...s, loading }),
      async fetch(signal) {
        signals.push(signal);
        gets += 1;
        if (gets === 1) return { rev: 1, seq: 10, loading: false };
        if (gets === 2) return get2.promise;
        if (gets === 3) return get3.promise;
        return get4.promise;
      },
    });

    const stop = engine.start();
    current().emit("ping", { seq: 1 });
    await flush();
    expect(gets).toBe(1);
    expect(engine.get()).toEqual({ rev: 1, seq: 10, loading: false });

    // Hold A -> gap -> commit(rev 2) + releaseA launches recovery GET #2.
    const releaseA = engine.hold();
    current().emit("gap", { seq: 20 });
    engine.commit({ rev: 2, seq: 10, loading: false });
    expect(engine.get().loading).toBe(true);
    releaseA();
    await flush();
    expect(gets).toBe(2);
    expect(signals[1]?.aborted).toBe(false);

    // Hold B aborts recovery GET #2 while retaining gap debt!
    const releaseB = engine.hold();
    expect(signals[1]?.aborted).toBe(true);
    engine.commit({ rev: 3, seq: 10, loading: false });
    expect(engine.get()).toEqual({ rev: 3, seq: 10, loading: true });
    releaseB();
    await flush();
    // Gap debt survived abort of GET #2 -> GET #3 launched!
    expect(gets).toBe(3);
    expect(engine.get().loading).toBe(true);

    // Even if aborted GET #2 resolves late, it does nothing.
    get2.resolve({ rev: 99, seq: 21, loading: false });
    await flush();
    expect(engine.get().rev).toBe(3);

    // Another gap arrives during GET #3 -> GET #3 settling must schedule GET #4.
    current().emit("gap", { seq: 30 });
    get3.resolve({ rev: 4, seq: 25, loading: false });
    await flush();
    expect(gets).toBe(4);
    expect(engine.get()).toEqual({ rev: 4, seq: 25, loading: true });

    // GET #4 settles cleanly -> loading:false.
    get4.resolve({ rev: 5, seq: 35, loading: false });
    await flush();
    expect(engine.get()).toEqual({ rev: 5, seq: 35, loading: false });
    expect(gets).toBe(4);

    stop();
  });

  test("Test 3 (Post-Unmount Zombie — Symptom 4): stop() freezes state with 0 post-stop GETs and 0 notifications", async () => {
    const { client, current } = makeFeed();
    const dep = feedDep.work("rooms@doc:zombie");
    let gets = 0;

    const engine = createLiveRead<{ rev: number; seq: number; loading: boolean }>({
      initial: { rev: 0, seq: -1, loading: true },
      source: client,
      isStale: (s, fact) =>
        staleUnder({ seq: s.seq, deps: [dep] }, fact) &&
        (fact.event.kind !== "work" || fact.event.revision !== s.rev),
      project: (s, loading) => (s.loading === loading ? s : { ...s, loading }),
      async fetch() {
        gets += 1;
        return { rev: 1, seq: 10, loading: false };
      },
    });

    const stop = engine.start();
    current().emit("ping", { seq: 1 });
    await flush();
    expect(gets).toBe(1);

    const releaseA = engine.hold();
    current().emit("gap", { seq: 15 });
    await flush();
    const frozenBeforeStop = engine.get();

    let postStopNotifications = 0;
    const unsub = engine.subscribe(() => {
      postStopNotifications += 1;
    });

    stop();

    // Post-stop commit, release, invalidate, refresh, and feed facts/gaps must all no-op.
    engine.commit({ rev: 2, seq: 10, loading: false });
    releaseA();
    engine.invalidate();
    engine.refresh();
    current().emit("fact", {
      seq: 20,
      event: { kind: "work", dep, key: "rooms@doc:zombie", revision: 9 },
    });
    current().emit("gap", { seq: 21 });
    await flush();

    expect(gets).toBe(1);
    expect(postStopNotifications).toBe(0);
    expect(engine.get()).toBe(frozenBeforeStop);
    unsub();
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
    await flush();
    expect(gets).toBe(1);
    expect(work.get().value).toEqual({ doc: { note: "v1" }, revision: 1, seq: 10 });

    const writing = work.apply([{ path: ["note"], value: "v2" }]);
    await flush();

    current().emit("fact", {
      seq: 11,
      event: { kind: "work", dep, key: wKey, revision: 2 },
    });
    await flush();

    applyGate.resolve(Response.json({ ok: true, doc: { note: "v2" }, revision: 2 }));
    const outcome = await writing;
    await flush();

    expect(outcome).toEqual({ ok: true, revision: 2 });
    expect(work.get().value?.revision).toBe(2);
    expect(work.get().loading).toBe(false);
    expect(gets).toBe(1);

    stop();
  });

  test("Test 1a (External Higher-Revision Fact During Held Write — kills Mutant W6): flips loading:true while held and recovers after release", async () => {
    const { client: feedClient, current } = makeFeed();
    const applyGate = deferred<Response>();
    const recoveryGet = deferred<Response>();
    let gets = 0;

    const pe = createPeClient("", async (_url, init) => {
      if (init?.method === "GET") {
        gets += 1;
        if (gets === 1) return Response.json({ doc: { note: "v1" }, revision: 1, seq: 10 });
        return recoveryGet.promise;
      }
      return applyGate.promise;
    });

    const work = openWork(key, workSchema, { feed: feedClient, client: pe });
    const stop = work.start();
    current().emit("ping", { seq: 1 });
    await flush();
    expect(gets).toBe(1);
    expect(work.get().loading).toBe(false);

    // Start held write; NO gap — external higher-revision work fact (rev 3) arrives while held.
    const writing = work.apply([{ path: ["note"], value: "v2" }]);
    await flush();
    current().emit("fact", {
      seq: 12,
      event: { kind: "work", dep, key: wKey, revision: 3 },
    });
    await flush();

    // State must honestly project loading:true while held, with 0 recovery GETs yet.
    expect(work.get().loading).toBe(true);
    expect(gets).toBe(1);

    // Write commits rev 2 and releases: external rev 3 fact remains stale -> launches recovery GET #2.
    applyGate.resolve(Response.json({ ok: true, doc: { note: "v2" }, revision: 2 }));
    expect(await writing).toEqual({ ok: true, revision: 2 });
    await flush();
    expect(gets).toBe(2);
    expect(work.get().loading).toBe(true);

    recoveryGet.resolve(Response.json({ doc: { note: "v3-external" }, revision: 3, seq: 12 }));
    await flush();
    expect(work.get()).toEqual({
      value: { doc: { note: "v3-external" }, revision: 3, seq: 12 },
      error: null,
      loading: false,
    });

    stop();
  });

  test("preserves gap when an older GET overlaps a held write (P-001)", async () => {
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
    await flush();
    expect(gets).toBe(1);

    // Start GET #2 via external fact.
    current().emit("fact", {
      seq: 11,
      event: { kind: "work", dep, key: wKey, revision: 99 },
    });
    await flush();
    expect(gets).toBe(2);

    // Start write (aborts GET #2, retains debt) + emit gap.
    const writing = work.apply([{ path: ["note"], value: "v2" }]);
    await flush();
    current().emit("gap", { seq: 20 });
    await flush();

    // Late GET #2 resolves while held -> ignored, 0 recovery GETs yet.
    secondGet.resolve(Response.json({ doc: { note: "v1-old" }, revision: 1, seq: 11 }));
    await flush();
    expect(gets).toBe(2);

    // Write commits rev 2 + releases -> recovery GET #3 fires and settles rev 3.
    applyGate.resolve(Response.json({ ok: true, doc: { note: "v2" }, revision: 2 }));
    expect(await writing).toEqual({ ok: true, revision: 2 });
    await flush();

    expect(gets).toBe(3);
    expect(work.get().value).toEqual({ doc: { note: "v3-recovered" }, revision: 3, seq: 25 });
    expect(work.get().loading).toBe(false);

    stop();
  });

  test("serializes queued writes against expectedRevision and preserves gap across holds 2->1->0", async () => {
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
    await flush();
    expect(gets).toBe(1);

    const p1 = work.apply([{ path: ["note"], value: "v2" }]);
    const p2 = work.apply([{ path: ["note"], value: "v3" }]);
    await flush();
    expect(expectedRevisions).toEqual([1]);

    current().emit("gap", { seq: 30 });
    await flush();
    expect(work.get().loading).toBe(true);

    write1Gate.resolve(Response.json({ ok: true, doc: { note: "v2" }, revision: 2 }));
    expect(await p1).toEqual({ ok: true, revision: 2 });
    await flush();
    expect(expectedRevisions).toEqual([1, 2]);
    expect(work.get().loading).toBe(true);
    expect(gets).toBe(1);

    write2Gate.resolve(Response.json({ ok: true, doc: { note: "v3" }, revision: 3 }));
    expect(await p2).toEqual({ ok: true, revision: 3 });
    await flush();
    expect(gets).toBe(2);
    expect(work.get().value).toEqual({ doc: { note: "v4-recovered" }, revision: 4, seq: 35 });
    expect(work.get().loading).toBe(false);

    stop();
  });

  test("P-011: queued edit B uses edit A's accepted revision after stop() while UI snapshot stays frozen with 0 post-stop GETs", async () => {
    const { client: feedClient, current } = makeFeed();
    const writeAGate = deferred<Response>();
    const expectedRevisions: number[] = [];
    let gets = 0;

    const pe = createPeClient("", async (_url, init) => {
      if (init?.method === "GET") {
        gets += 1;
        return Response.json({ doc: { note: "v1" }, revision: 1, seq: 10 });
      }
      const body = JSON.parse(String(init?.body)) as { expectedRevision: number };
      expectedRevisions.push(body.expectedRevision);
      if (expectedRevisions.length === 1) return writeAGate.promise;
      return Response.json({ ok: true, doc: { note: "v3" }, revision: 3 });
    });

    const work = openWork(key, workSchema, { feed: feedClient, client: pe });
    const stop = work.start();
    current().emit("ping", { seq: 1 });
    await flush();
    expect(gets).toBe(1);
    expect(work.get().value?.revision).toBe(1);

    const editA = work.apply([{ path: ["note"], value: "v2" }]);
    const editB = work.apply([{ path: ["note"], value: "v3" }]);
    await flush();
    expect(expectedRevisions).toEqual([1]);

    const frozen = work.get();
    let postStopNotifications = 0;
    const unsub = work.subscribe(() => {
      postStopNotifications += 1;
    });

    // Unmount before edit A settles.
    stop();

    // Edit A lands rev 2; queued edit B must send expectedRevision: 2 (not frozen rev 1) and land rev 3.
    writeAGate.resolve(Response.json({ ok: true, doc: { note: "v2" }, revision: 2 }));
    expect(await editA).toEqual({ ok: true, revision: 2 });
    expect(await editB).toEqual({ ok: true, revision: 3 });
    await flush();

    expect(expectedRevisions).toEqual([1, 2]);
    expect(gets).toBe(1);
    expect(postStopNotifications).toBe(0);
    expect(work.get()).toBe(frozen);
    unsub();
  });

  test("P-012: failed recovery GET (503) surfaces error without infinite retry and keeps gap debt until next commit recovers", async () => {
    const { client: feedClient, current } = makeFeed();
    const writeAGate = deferred<Response>();
    const writeBGate = deferred<Response>();
    let gets = 0;
    let applies = 0;

    const pe = createPeClient("", async (_url, init) => {
      if (init?.method === "GET") {
        gets += 1;
        if (gets === 1) return Response.json({ doc: { note: "v1" }, revision: 1, seq: 10 });
        if (gets === 2) return new Response("Service Unavailable", { status: 503 });
        return Response.json({ doc: { note: "v4-recovered" }, revision: 4, seq: 25 });
      }
      applies += 1;
      return applies === 1 ? writeAGate.promise : writeBGate.promise;
    });

    const work = openWork(key, workSchema, { feed: feedClient, client: pe });
    const stop = work.start();
    current().emit("ping", { seq: 1 });
    await flush();
    expect(gets).toBe(1);

    // Hold write A + gap -> commit A (rev 2) -> recovery GET #2 fails with 503.
    const pA = work.apply([{ path: ["note"], value: "v2" }]);
    await flush();
    current().emit("gap", { seq: 15 });
    writeAGate.resolve(Response.json({ ok: true, doc: { note: "v2" }, revision: 2 }));
    expect(await pA).toEqual({ ok: true, revision: 2 });
    await flush();

    // Error surfaced, loading:false, and NO infinite retry loop (gets stayed at 2).
    expect(gets).toBe(2);
    expect(work.get()).toEqual({
      value: { doc: { note: "v2" }, revision: 2, seq: 10 },
      error: "Work read refused (503)",
      loading: false,
    });

    // Subsequent commit B (rev 3) must still see unretired gap debt, launch GET #3 (200), and settle clean.
    const pB = work.apply([{ path: ["note"], value: "v3" }]);
    await flush();
    writeBGate.resolve(Response.json({ ok: true, doc: { note: "v3" }, revision: 3 }));
    expect(await pB).toEqual({ ok: true, revision: 3 });
    await flush();

    expect(gets).toBe(3);
    expect(work.get()).toEqual({
      value: { doc: { note: "v4-recovered" }, revision: 4, seq: 25 },
      error: null,
      loading: false,
    });

    stop();
  });

  test("P-013: openWork.start() cleanup aborts inflight GET, closes feed, and suppresses later updates", async () => {
    const { client: feedClient, current } = makeFeed();
    const pendingGet = deferred<Response>();
    const signals: AbortSignal[] = [];

    const pe = createPeClient("", async (_url, init) => {
      if (init?.signal) signals.push(init.signal);
      return pendingGet.promise;
    });

    const work = openWork(key, workSchema, { feed: feedClient, client: pe });
    const stop = work.start();
    current().emit("ping", { seq: 1 });
    await flush();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    let notifiedAfterStop = 0;
    const unsub = work.subscribe(() => {
      notifiedAfterStop += 1;
    });

    stop();
    expect(signals[0]?.aborted).toBe(true);
    expect(current().closed).toBe(true);

    pendingGet.resolve(Response.json({ doc: { note: "late" }, revision: 1, seq: 2 }));
    current().emit("gap", { seq: 3 });
    await flush();
    expect(notifiedAfterStop).toBe(0);
    expect(work.get().value).toBeUndefined();
    unsub();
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
        state: store.getEntry({ kind: "shell" }).engine.get().reading.state,
      });
    });

    current().emit("ping", { seq: 1 });
    await flush();
    expect(reads).toBe(1);

    current().emit("fact", {
      seq: 11,
      event: { kind: "work", dep: shellDep, key: "shell@host", revision: 2 },
    });
    await flush();

    first.resolve(
      Response.json({
        value: shellTransfer(10),
        seq: 10,
        deps: [shellDep],
        ranOn: { kind: "live", capturing: false },
        evaluation: "e1",
      }),
    );
    await flush();

    expect(reads).toBe(2);
    expect(observed).toEqual([{ seq: 10, fresh: false, state: "loading" }]);

    second.resolve(
      Response.json({
        value: shellTransfer(11),
        seq: 11,
        deps: [shellDep],
        ranOn: { kind: "live", capturing: false },
        evaluation: "e2",
      }),
    );
    await flush();

    expect(observed).toEqual([
      { seq: 10, fresh: false, state: "loading" },
      { seq: 11, fresh: true, state: "ready" },
    ]);

    unsubscribe();
  });
});
