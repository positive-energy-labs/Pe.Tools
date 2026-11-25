import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { registryService, harnessThreads, testSpawner } from "./effect-test.ts";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessEvent, HarnessThreadBody, ReadingFrame } from "@pe/agent-contracts";
import { bindWork, documentKeySchema, documentLineageEventSchema } from "@pe/agent-contracts";
import { resourceResponse, RouteWorkspace, type ResourceObserver } from "@pe/runtime";
import { setRuntimeTraceSink, type RuntimeTraceEvent } from "@pe/runtime/trace-port";
import { writeFileSync } from "node:fs";
import { z } from "zod";
import { human, actAs } from "./callers.ts";
import { HostLog } from "../src/host-log.ts";
import { createProviders } from "../src/harness/providers.ts";
import type { HarnessThreads } from "../src/harness/threads.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { lineageWorkMoves } from "../src/session-inventory.ts";
import { createShellState } from "../src/shell-state.ts";

let root = "";
let previousLocalAppData: string | undefined;
const closers: (() => Promise<unknown>)[] = [];
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "pe-thread-readings-"));
  previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  process.env.PE_HARNESS_ADAPTER_CLAUDE = join(import.meta.dirname, "fake-acp-agent.mjs");
});
afterAll(async () => {
  await Promise.all(closers.map((close) => close()));
  delete process.env.PE_HARNESS_ADAPTER_CLAUDE;
  if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = previousLocalAppData;
  await rm(root, { recursive: true, force: true });
});

async function host(limits?: { segmentBytes: number; segments: number; entryBytes: number }) {
  const log = new HostLog(stateFixture(join(root, "log", randomUUID())), Date.now, limits);
  const threads = await harnessThreads({
    runs: registryService(),
    root: stateFixture(join(root, "threads")),
    log,
    worldRoot: tmpdir(),
    mcpServer: () => ({ name: "pea", command: "unused", args: [], env: [] }),
    providers: createProviders({
      spawner: testSpawner(),
      shellPath: async () => "",
      probeOnStart: false,
    }),
  });
  closers.push(threads.close);
  const observe: ResourceObserver = (request, publish, after) =>
    threads.observe(request, publish, after) ??
    (publish({ kind: "failure", key: "", error: "unowned" }), () => {});
  const call = async (method: string, path: string, body?: object) => {
    const response = await actAs(human, () =>
      threads.fetch(
        new Request(`http://host${path}`, {
          method,
          headers: method === "GET" ? {} : { "content-type": "application/json" },
          body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
        }),
      ),
    );
    return response.json();
  };
  /** One Readings connection: frames as they arrive, with the SSE id each carried. */
  const connect = (keys: object[], after?: number) => {
    const abort = new AbortController();
    const url = `http://host/pe/resources?keys=${encodeURIComponent(JSON.stringify(keys))}${after === undefined ? "" : `&after=${after}`}`;
    const response = resourceResponse(new Request(url, { signal: abort.signal }), observe);
    const reader = response.body!.getReader();
    const frames: (ReadingFrame & { sse?: number })[] = [];
    let buffer = "";
    const next = async () => {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const id = /^id: (\d+)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (!data) continue;
          const frame = { ...JSON.parse(data), ...(id ? { sse: Number(id) } : {}) };
          frames.push(frame);
          return frame as ReadingFrame & { sse?: number };
        }
        const { value, done } = await reader.read();
        if (done) throw Error("stream ended");
        buffer += new TextDecoder().decode(value);
      }
    };
    return { abort, next, frames, response };
  };
  return { threads, log, call, connect };
}

test("Save As rekeys a persisted thread target and defers notification until commit", async () => {
  const { threads, call } = await host();
  const id = "standalone-lineage";
  const from = documentKeySchema.parse("project:file:C:/Models/Before.rvt"),
    to = documentKeySchema.parse("project:file:C:/Models/After.rvt");
  const request = { kind: "document", key: from };
  expect(
    await call("PUT", "/pe/scope/" + id, { expectedRevision: 0, targets: [{ request }] }),
  ).toMatchObject({ ok: true });
  const revisions: number[] = [];
  const stop = threads.heads.observe(id, ({ value }) => revisions.push(value.revision));
  await Promise.resolve();
  const move = { from, to };
  threads.heads.rekey([move]); // The shell publish fails after the head file is durable.
  expect(threads.heads.read(id)).toMatchObject({
    revision: 2,
    targets: [{ request: { ...request, key: to } }],
  });
  expect(revisions).toEqual([1]);
  threads.heads.rekey([move])(); // Replay publishes the already durable revision.
  threads.heads.rekey([move])();
  expect(revisions).toEqual([1, 2]);
  stop();
});

test.each(["live", "cold", "reordered", "gap"] as const)(
  "Save As preserves the same two-hop postimage (%s)",
  async (mode) => {
    const { threads, call } = await host();
    const id = `lineage-${mode}`;
    const first = documentKeySchema.parse("project:file:a");
    const middle = documentKeySchema.parse("project:file:b");
    const last = documentKeySchema.parse("project:file:c");
    const fence = (keyEpoch: number) => ({ incarnationId: "sdk", openId: "open", keyEpoch });
    const event = (seq: number, fromKey: typeof first, toKey: typeof first) =>
      documentLineageEventSchema.parse({
        kind: "save-as",
        lineageId: `hop-${seq}`,
        incarnationId: "sdk",
        seq,
        fromKey,
        toKey,
        fromFence: fence(seq - 1),
        toFence: fence(seq),
      });
    const a = event(1, first, middle);
    const b = event(2, middle, last);
    expect(
      await call("PUT", "/pe/scope/" + id, {
        expectedRevision: 0,
        targets: [{ request: { kind: "document", key: first } }],
      }),
    ).toMatchObject({ ok: true });
    const workspace = new RouteWorkspace({
      registrations: [
        {
          spec: {
            route: "witness",
            title: "Work witness",
            description: "Save As witness",
            schema: z.object({ count: z.number().default(0) }).prefault({}),
          },
        },
      ],
      store: fileRouteDocumentStore(stateFixture(join(root, id))),
    });
    const scope = (key: typeof first) => bindWork("witness", key);
    expect(
      await workspace.apply(
        scope(first),
        "witness",
        { kind: "human", via: "local" },
        [{ path: ["count"], value: 7 }],
        0,
      ),
    ).toMatchObject({ ok: true, revision: 1 });
    const field = { revision: 3, value: { note: "parked" } };
    const tab = {
      id: randomUUID(),
      link: "/pea?target=" + encodeURIComponent(first),
      route: "chat",
      at: new Date(0).toISOString(),
    };
    let persisted: Parameters<typeof createShellState>[0]["initial"] = {
      places: { places: [tab], fields: { [first]: field } },
      selected: null,
      delivered: {},
      seen: {},
      lineage: {},
    };
    const open = () =>
      createShellState({
        incarnation: 1,
        initial: persisted,
        persist: (state) => {
          persisted = state;
        },
      });
    const shell = open();
    let relocations = 0;
    const relocate: NonNullable<Parameters<typeof shell.ingest>[1]> = (events, finish) => {
      relocations++;
      const moves = lineageWorkMoves(events);
      return workspace.applyDocumentLineage(moves, () => {
        const publish = threads.heads.rekey(moves);
        finish([{ id, head: threads.heads.read(id) }]);
        publish();
      });
    };
    const snapshot = (key: typeof first, keyEpoch: number, lineage: readonly (typeof a)[]) => ({
      documents: [{ key, fence: fence(keyEpoch) }],
      sessions: [],
      lineage,
    });
    const events: RuntimeTraceEvent[] = [];
    const trace = process.env.PE_SHELL_COLD_TRACE;
    const stopTrace =
      mode === "reordered" && trace
        ? setRuntimeTraceSink((event) => {
            if (event.kind.startsWith("shell-")) events.push(event);
          })
        : () => {};
    const transfers: string[][] = [];
    const unsubscribe = shell.subscribe((transfer) =>
      transfers.push(transfer.frames.map(({ domain }) => domain)),
    );
    try {
      if (mode === "live") {
        await shell.ingest(snapshot(first, 0, []));
        await shell.ingest(snapshot(middle, 1, [a]), relocate);
      }
      if (mode === "gap") {
        await expect(shell.ingest(snapshot(last, 2, [b]), relocate)).rejects.toThrow(
          "expected 1, received 2",
        );
        const later = event(3, middle, last);
        await expect(shell.ingest(snapshot(last, 3, [a, later]), relocate)).rejects.toThrow(
          "expected 2, received 3",
        );
        expect(relocations).toBe(0);
        expect(transfers).toHaveLength(1);
        expect(persisted.places.fields).toEqual({ [first]: field });
        expect(threads.heads.read(id).revision).toBe(1);
        expect(await workspace.read(scope(first), "witness")).toMatchObject({ doc: { count: 7 } });
        expect(await workspace.read(scope(last), "witness")).toBeNull();
      }
      const arrivals = mode === "reordered" ? [b, a, b] : [a, b];
      await shell.ingest(snapshot(last, 2, arrivals), relocate);
      expect(transfers.at(-1)).toEqual(["Inventory", "Places", "Threads"]);
      expect(relocations).toBe(mode === "live" ? 2 : 1);
      expect(persisted.lineage).toEqual({ "hop-1": 1, "hop-2": 2 });
      expect(persisted.lineageThrough).toEqual({ sdk: 2 });
      expect(persisted.places).toEqual({
        fields: { [last]: field },
        places: [{ ...tab, link: "/pea?target=" + encodeURIComponent(last) }],
      });
      expect(threads.heads.read(id)).toMatchObject({
        revision: 3,
        targets: [{ request: { kind: "document", key: last } }],
      });
      expect(await workspace.read(scope(last), "witness")).toMatchObject({
        revision: 1,
        doc: { count: 7 },
      });
      expect(await workspace.read(scope(first), "witness")).toBeNull();
      expect(await workspace.read(scope(middle), "witness")).toBeNull();
      const count = transfers.length;
      await shell.ingest(snapshot(last, 2, [b, a]), relocate);
      expect(transfers).toHaveLength(count);
      if (mode === "reordered" && trace) writeFileSync(trace, JSON.stringify(events));
      await open().ingest(snapshot(last, 2, [b]), () => {
        throw Error("Restart must replay no store moves");
      });
    } finally {
      unsubscribe();
      stopTrace();
    }
  },
);

/** The fold every client runs: apply a thread event once, in seq order; a hole is a gap. */
function follow(events: HarnessEvent[]) {
  let gaps = 0;
  return {
    events,
    get gaps() {
      return gaps;
    },
    apply(event: HarnessEvent) {
      const last = events.at(-1)?.seq ?? 0;
      if (event.seq <= last) return;
      if (event.seq !== last + 1) gaps++;
      else events.push(event);
    },
  };
}

const until = async (
  read: () => Promise<HarnessThreadBody>,
  done: (b: HarnessThreadBody) => boolean,
) => {
  for (let i = 0; i < 200; i++) {
    const body = await read();
    if (done(body)) return body;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw Error("timed out");
};
const ended = (body: HarnessThreadBody, count: number) =>
  body.events.filter((e) => e.kind === "turn_end").length === count && !body.running;

test("a reconnect from the cursor after a dropped connection yields the identical thread", async () => {
  const { call, connect } = await host();
  const id = (await call("POST", "/pe/threads", { providerId: "claude" })).id as string;
  const read = () => call("GET", `/pe/threads/${id}`) as Promise<HarnessThreadBody>;
  await call("POST", `/pe/threads/${id}/prompt`, { id: randomUUID(), text: "hello" });
  await until(read, (b) => ended(b, 1));

  // A fresh connection has no history to replay: a gap, carrying the cursor to resume from.
  const key = { kind: "thread", thread: id };
  const first = connect([key]);
  const opened = await first.next();
  expect(opened).toMatchObject({ kind: "gap", dropped: null });
  let cursor = opened.sse!;
  expect(cursor).toBeGreaterThan(0);
  const state = follow([...(await read()).events]);

  await call("POST", `/pe/threads/${id}/prompt`, { id: randomUUID(), text: "one" });
  for (;;) {
    const frame = await first.next();
    cursor = frame.sse ?? cursor;
    if (frame.kind === "event") state.apply(frame.value as HarnessEvent);
    if (frame.kind === "event" && (frame.value as HarnessEvent).kind === "turn_end") break;
  }
  first.abort.abort();

  // Missed while disconnected.
  await call("POST", `/pe/threads/${id}/prompt`, { id: randomUUID(), text: "two" });
  await until(read, (b) => ended(b, 3));

  const second = connect([key], cursor);
  for (;;) {
    const frame = await second.next();
    if (frame.kind !== "event") throw Error(`expected an event, got ${frame.kind}`);
    expect(frame.sse).toBeGreaterThan(cursor);
    cursor = frame.sse!;
    state.apply(frame.value as HarnessEvent);
    if ((frame.value as HarnessEvent).kind === "turn_end") break;
  }
  second.abort.abort();
  expect(state.gaps).toBe(0);
  expect(state.events).toEqual((await read()).events);
});

test("a cursor older than retention reads as a gap, never a silent hole", async () => {
  const { call, connect } = await host({ segmentBytes: 300, segments: 2, entryBytes: 64 * 1024 });
  const id = (await call("POST", "/pe/threads", { providerId: "claude" })).id as string;
  const read = () => call("GET", `/pe/threads/${id}`) as Promise<HarnessThreadBody>;
  for (let turn = 1; turn <= 3; turn++) {
    await call("POST", `/pe/threads/${id}/prompt`, { id: randomUUID(), text: `t${turn}` });
    await until(read, (b) => ended(b, turn));
  }
  const stale = connect([{ kind: "thread", thread: id }], 1);
  expect(await stale.next()).toMatchObject({ kind: "gap", dropped: null });
  stale.abort.abort();
});
