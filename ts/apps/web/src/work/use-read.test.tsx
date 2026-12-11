// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import {
  documentKeySchema,
  feedDep,
  staleUnder,
  type FeedDep,
  type RanOn,
} from "@pe/host-contracts/agent";
import { contract } from "@pe/host-contracts/agent/handle";
import { hostRead } from "@pe/host-contracts/agent/route";
import { fakeFeed } from "./feed.test-support";
import { useRead, type ReadOptions } from "./use-read";

const docA = documentKeySchema.parse("a");
const docB = documentKeySchema.parse("b");
const liveOrigin: RanOn = { kind: "live", capturing: false };
const fakeClient = (
  response: (...args: any[]) => Promise<Response>,
): NonNullable<ReadOptions["client"]> =>
  ({ response }) as unknown as NonNullable<ReadOptions["client"]>;

function answer(value: unknown, seq: number, deps: readonly FeedDep[], evaluation = "eval-1") {
  return Response.json({
    value,
    seq,
    deps,
    ranOn: liveOrigin,
    evaluation,
  });
}

test("surfaces seq, deps, ranOn, evaluation and enforces stale <=> fact.seq > held.seq && held.deps.includes(fact.event.dep)", async () => {
  const feed = fakeFeed();
  let version = 1;
  const depA = feedDep.document(docA);
  const depB = feedDep.document(docB);
  const response = vi.fn(async () => answer({ n: version++ }, 10, [depA], `eval-${version - 1}`));
  const client = fakeClient(response);

  const hook = renderHook(() =>
    useRead(
      "fans.calc",
      { fan: "F-1" },
      { schema: z.object({ n: z.number() }), feed: feed.feed, client },
    ),
  );
  await waitFor(() => expect(feed.sources).toHaveLength(1));
  act(() => feed.source.ping(10));
  await waitFor(() => expect(hook.result.current.status).toBe("ready"));

  expect(hook.result.current).toMatchObject({
    status: "ready",
    data: { n: 1 },
    seq: 10,
    deps: [depA],
    ranOn: liveOrigin,
    evaluation: "eval-1",
    error: null,
  });

  // Fact with seq <= held.seq (even with matching dep) MUST NOT re-read.
  act(() => feed.source.fact(9, { kind: "reading", key: "doc:a", dep: depA }));
  act(() => feed.source.fact(10, { kind: "reading", key: "doc:a", dep: depA }));
  // Fact with seq > held.seq but non-matching dep MUST NOT re-read.
  act(() => feed.source.fact(11, { kind: "reading", key: "doc:b", dep: depB }));
  expect(response).toHaveBeenCalledTimes(1);

  // Fact with seq > held.seq AND matching dep MUST re-read.
  act(() => feed.source.fact(12, { kind: "reading", key: "doc:a", dep: depA }));
  await waitFor(() => expect(hook.result.current.data).toEqual({ n: 2 }));
  expect(response).toHaveBeenCalledTimes(2);
  expect(hook.result.current.evaluation).toBe("eval-2");
});

test("gap on FeedClient triggers re-read-all across active useRead hooks", async () => {
  const feed = fakeFeed();
  let countA = 1;
  let countB = 100;
  const response = vi.fn(async (_id: string, input: { body: { read: string } }) =>
    input.body.read === "read.a"
      ? answer(countA++, 5, [feedDep.document(docA)])
      : answer(countB++, 5, [feedDep.document(docB)]),
  );
  const client = fakeClient(response);

  const a = renderHook(() =>
    useRead("read.a", {}, { schema: z.number(), feed: feed.feed, client }),
  );
  const b = renderHook(() =>
    useRead("read.b", {}, { schema: z.number(), feed: feed.feed, client }),
  );
  await waitFor(() => expect(feed.sources).toHaveLength(1));
  act(() => feed.source.ping(5));
  await waitFor(() => expect(a.result.current.data).toBe(1));
  await waitFor(() => expect(b.result.current.data).toBe(100));

  act(() => feed.source.gap(50));
  await waitFor(() => expect(a.result.current.data).toBe(2));
  await waitFor(() => expect(b.result.current.data).toBe(101));
});

test("409 read.refresh-needed adopts { seq, deps } from error.details and auto-retries on matching fact (P22b)", async () => {
  const feed = fakeFeed();
  const dep = feedDep.document(docA);
  const response = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: "read.refresh-needed",
            message: "Input moved mid-evaluation",
            details: { seq: 20, deps: [dep] },
          },
        },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(answer({ ok: true }, 25, [dep], "eval-recovered"));
  const client = fakeClient(response);

  const hook = renderHook(() =>
    useRead("fans.calc", {}, { schema: z.object({ ok: z.boolean() }), feed: feed.feed, client }),
  );
  await waitFor(() => expect(feed.sources).toHaveLength(1));
  act(() => feed.source.ping(20));
  await waitFor(() => expect(hook.result.current.status).toBe("error"));

  expect(hook.result.current.seq).toBe(20);
  expect(hook.result.current.deps).toEqual([dep]);

  // Unrelated dep at seq 21 does not trigger retry.
  act(() => feed.source.fact(21, { kind: "reading", key: "other", dep: feedDep.machine }));
  expect(response).toHaveBeenCalledTimes(1);

  // Matching dep at seq 22 triggers automatic re-read and recovers from error.
  act(() => feed.source.fact(22, { kind: "reading", key: "doc:a", dep }));
  await waitFor(() => expect(hook.result.current.status).toBe("ready"));
  expect(hook.result.current.data).toEqual({ ok: true });
  expect(hook.result.current.seq).toBe(25);
  expect(response).toHaveBeenCalledTimes(2);
});

test("file:firm/Settings, file:pods/., and saved-capture deps trigger refresh via staleUnder (P22b)", async () => {
  const feed = fakeFeed();
  const firmSettingsDep = feedDep.settings("firm", "Fans");
  const podsHomeDep = feedDep.home("pods");
  const captureDep = feedDep.capture("families-matrix", "cap-1");
  expect(firmSettingsDep).toBe("file:firm/Settings");
  expect(podsHomeDep).toBe("file:pods/.");
  expect(captureDep).toBe("file:captures/families-matrix/cap-1");

  expect(
    staleUnder(
      { seq: 10, deps: [firmSettingsDep, podsHomeDep, captureDep] },
      { seq: 11, event: { kind: "reading", key: "settings", dep: firmSettingsDep } },
    ),
  ).toBe(true);
  expect(
    staleUnder(
      { seq: 10, deps: [firmSettingsDep, podsHomeDep, captureDep] },
      { seq: 11, event: { kind: "reading", key: "pods", dep: podsHomeDep } },
    ),
  ).toBe(true);
  expect(
    staleUnder(
      { seq: 10, deps: [firmSettingsDep, podsHomeDep, captureDep] },
      { seq: 11, event: { kind: "reading", key: "capture", dep: captureDep } },
    ),
  ).toBe(true);

  let n = 1;
  let seq = 10;
  const response = vi.fn(async () => answer(n++, seq, [firmSettingsDep, podsHomeDep, captureDep]));
  const client = fakeClient(response);

  const hook = renderHook(() =>
    useRead("composite.read", {}, { schema: z.number(), feed: feed.feed, client }),
  );
  await waitFor(() => expect(feed.sources).toHaveLength(1));
  act(() => feed.source.ping(10));
  await waitFor(() => expect(hook.result.current.data).toBe(1));

  seq = 11;
  act(() => feed.source.fact(11, { kind: "reading", key: "firm", dep: firmSettingsDep }));
  await waitFor(() => expect(hook.result.current.data).toBe(2));

  seq = 12;
  act(() => feed.source.fact(12, { kind: "reading", key: "pods", dep: podsHomeDep }));
  await waitFor(() => expect(hook.result.current.data).toBe(3));

  seq = 13;
  act(() => feed.source.fact(13, { kind: "reading", key: "capture", dep: captureDep }));
  await waitFor(() => expect(hook.result.current.data).toBe(4));
});

test("null args stays idle and subscribes to nothing; HostRead fixture provider runs without feed", async () => {
  const feed = fakeFeed();
  const response = vi.fn();
  const idle = renderHook(() =>
    useRead("fans.calc", null, { feed: feed.feed, client: fakeClient(response) }),
  );
  expect(idle.result.current).toMatchObject({
    status: "idle",
    data: undefined,
    seq: undefined,
    deps: [],
    error: null,
  });
  expect(feed.sources).toHaveLength(0);
  expect(response).not.toHaveBeenCalled();

  const demoContract = contract("demo.fixture", {
    input: z.object({ id: z.string() }),
    data: z.object({ label: z.string() }),
    uses: [],
    subject: "None",
  });
  const readDef = hostRead(demoContract, {
    demo: (input) => ({
      data: { label: `demo:${input.id}` },
      coverage: { requested: [], covered: [], unknown: [], refused: [] },
    }),
  });
  const fixed = renderHook(() =>
    useRead<{ label: string }>(readDef, { id: "x" }, { fixture: "demo", feed: feed.feed }),
  );
  await waitFor(() => expect(fixed.result.current.status).toBe("ready"));
  expect(fixed.result.current.data).toEqual({ label: "demo:x" });
  expect(fixed.result.current.ranOn).toEqual({ kind: "fixture", name: "demo" });
});
