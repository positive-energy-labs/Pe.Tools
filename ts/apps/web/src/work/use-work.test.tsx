import { documentKeySchema } from "@pe/host-contracts/agent";
// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { bindWork, workKey, type RouteStatePatch, type StepRef } from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { fakeFeed } from "./feed.test-support";
import { useWork } from "./use-work";

/** The host's stateless answer around `value` (Seam 1). */
const answer = (value: unknown) => ({
  value,
  seq: 0,
  deps: [],
  ranOn: { kind: "fixture", name: "web" },
  evaluation: "fixture",
});

const tool = { route: "fans", schema: z.object({ name: z.string() }) };
const key = bindWork("fans", documentKeySchema.parse("a"));
const address = workKey(key);
const json = (value: unknown, status = 200) => Response.json(value, { status });

/** The host's Work doors over one in-memory Work, with the feed position each read reports. */
function fakeHost(feed = fakeFeed()) {
  const past: string[] = [];
  const future: string[] = [];
  const host = {
    sources: feed.sources,
    get source() {
      return feed.source;
    },
    doc: { name: "one" },
    revision: 1,
    seq: 10,
    calls: [] as { id: string; query: unknown; body: any }[],
    /** The status every Work read answers with; not 200 refuses it. */
    readStatus: 200,
    /** Another author's edit: the Work moves and the feed says so. */
    moved(name: string) {
      host.doc = { name };
      host.revision += 1;
      host.seq += 1;
      feed.source.fact(host.seq, {
        kind: "work",
        key: address,
        revision: host.revision,
        dep: feedDep.work(address),
      });
    },
  };
  const step = (direction: "undo" | "redo"): StepRef | null => {
    const from = direction === "undo" ? past : future;
    return from.length ? { work: key, revision: host.revision, label: from.at(-1)! } : null;
  };
  const written = (name: string) => {
    host.doc = { name };
    host.revision += 1;
    return json({ ok: true, revision: host.revision, doc: host.doc });
  };
  const client = {
    async response(id: string, input: { query?: unknown; body?: any }) {
      host.calls.push({ id, query: input.query, body: input.body });
      const body = input.body;
      if (id === "work.get")
        return json({ doc: host.doc, revision: host.revision, seq: host.seq }, host.readStatus);
      if (id === "reads.value")
        return json(
          answer({
            rows: [],
            undo: step("undo"),
            redo: step("redo"),
            refusal: { undo: past.length ? null : "Nothing of yours to undo", redo: null },
          }),
        );
      if (id === "work.apply") {
        if (body.expectedRevision !== host.revision)
          return json({
            ok: false,
            kind: "refused",
            error: `the document moved to r${host.revision}`,
            hint: "re-read before patching.",
            code: "stale_revision",
            revision: host.revision,
          });
        past.push(host.doc.name);
        future.length = 0;
        return written((body.patches as RouteStatePatch[])[0]!.value as string);
      }
      if (id === "work.history") {
        const [from, to] = body.direction === "undo" ? [past, future] : [future, past];
        to.push(host.doc.name);
        return written(from.pop()!);
      }
      throw Error(`unexpected ${id}`);
    },
  };
  return Object.assign(host, { ports: { feed: feed.feed, client: client as never } });
}

async function mount(host = fakeHost()) {
  const hook = renderHook(() =>
    useWork({ target: documentKeySchema.parse("a") }, tool, host.ports),
  );
  await waitFor(() => expect(host.sources).toHaveLength(1));
  act(() => host.source.ping(host.seq));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return { host, hook, work: () => hook.result.current };
}
const rename = (name: string): RouteStatePatch[] => [{ path: ["name"], value: name }];
const count = (host: ReturnType<typeof fakeHost>, id: string) =>
  host.calls.filter((call) => call.id === id).length;

test("loads the Work's snapshot once the feed is live", async () => {
  const { host, work } = await mount();
  expect(work()).toMatchObject({ doc: { name: "one" }, revision: 1, seq: 10, error: null });
  expect(work().key).toEqual(key);
  expect(host.calls).toEqual([
    { id: "work.get", query: { target: documentKeySchema.parse("a") }, body: undefined },
  ]);
});

test("a Work fact from the feed reads the snapshot again; other Works' facts do not", async () => {
  const { host, work } = await mount();
  act(() =>
    host.source.fact(11, {
      kind: "work",
      key: "fans/workspace:other",
      revision: 9,
      dep: feedDep.work("fans/workspace:other"),
    }),
  );
  act(() => host.source.fact(12, { kind: "reading", key: address, dep: feedDep.work(address) }));
  expect(count(host, "work.get")).toBe(1);

  host.seq = 12;
  act(() => host.moved("two"));
  await waitFor(() => expect(work().doc).toEqual({ name: "two" }));
  expect(work()).toMatchObject({ revision: 2, seq: 13, loading: false });
  expect(count(host, "work.get")).toBe(2);
});

test("apply sends the held revision and adopts the answer; its own echo costs no read", async () => {
  const { host, work } = await mount();
  let outcome: unknown;
  await act(async () => {
    const sent = work().apply(rename("two"), { label: "Rename" });
    // The host publishes the edit's fact before it answers the write.
    await waitFor(() => expect(count(host, "work.apply")).toBe(1));
    host.source.fact(11, { kind: "work", key: address, revision: 2, dep: feedDep.work(address) });
    outcome = await sent;
  });
  expect(outcome).toEqual({ ok: true, revision: 2 });
  expect(work()).toMatchObject({ doc: { name: "two" }, revision: 2 });
  expect(host.calls.at(-1)!.body).toMatchObject({
    patches: rename("two"),
    expectedRevision: 1,
    label: "Rename",
    press: expect.any(String),
  });
  expect(count(host, "work.get")).toBe(1);

  // Edits made back to back are sent in order, each on the revision the one before produced.
  await act(
    async () =>
      void (await Promise.all([work().apply(rename("three")), work().apply(rename("four"))])),
  );
  expect(host.calls.slice(-2).map((call) => call.body.expectedRevision)).toEqual([2, 3]);
  expect(work()).toMatchObject({ doc: { name: "four" }, revision: 4 });
});

test("a stale-revision refusal is surfaced and the snapshot is read again", async () => {
  const { host, work } = await mount();
  // Another author moved the Work and this tab has not heard yet.
  host.doc = { name: "theirs" };
  host.revision = 2;
  host.seq = 11;
  let outcome: unknown;
  await act(async () => void (outcome = await work().apply(rename("mine"))));
  expect(outcome).toEqual({ ok: false, stale: true, error: "the document moved to r2" });
  await waitFor(() => expect(work().doc).toEqual({ name: "theirs" }));
  expect(work()).toMatchObject({ revision: 2, seq: 11 });
});

test("undo and redo send the host Timeline's next step back as the fence", async () => {
  const { host, work } = await mount();
  await act(async () => void (await work().apply(rename("two"))));

  let outcome: unknown;
  await act(async () => void (outcome = await work().undo()));
  expect(outcome).toEqual({ ok: true, revision: 3 });
  expect(work()).toMatchObject({ doc: { name: "one" }, revision: 3 });
  const [read, stepped] = host.calls.slice(-2);
  expect(read!.body).toEqual({ read: "work.timeline", args: { works: [key] } });
  expect(stepped).toMatchObject({
    id: "work.history",
    query: { target: documentKeySchema.parse("a") },
    body: { direction: "undo", works: [key], expected: { work: key, revision: 2, label: "one" } },
  });

  await act(async () => void (outcome = await work().redo()));
  expect(outcome).toEqual({ ok: true, revision: 4 });
  expect(work()).toMatchObject({ doc: { name: "two" }, revision: 4 });

  // With no step to take, the host's reason is the refusal and no step is sent.
  await act(async () => void (await work().undo()));
  await act(async () => void (outcome = await work().undo()));
  expect(outcome).toEqual({ ok: false, stale: false, error: "Nothing of yours to undo" });
  expect(count(host, "work.history")).toBe(3);
});

test("a feed gap reads the snapshot again", async () => {
  const { host, work } = await mount();
  host.doc = { name: "missed" };
  host.revision = 6;
  host.seq = 80;
  act(() => host.source.gap(80));
  await waitFor(() => expect(work().doc).toEqual({ name: "missed" }));
  expect(work()).toMatchObject({ revision: 6, seq: 80 });
});

test("a failed read keeps the last document and says why", async () => {
  const { host, work } = await mount();
  host.readStatus = 403;
  act(() => host.moved("two"));
  await waitFor(() => expect(work().error).toBe("Work read refused (403)"));
  expect(work()).toMatchObject({ doc: { name: "one" }, revision: 1, loading: false });
});
