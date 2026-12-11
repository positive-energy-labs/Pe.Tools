import { documentKeySchema } from "@pe/host-contracts/agent";
import { lte } from "drizzle-orm";
import { peDbSchema } from "@pe/host-internal/sqlite";
import {
  bindWork,
  documentReadingKey,
  feedCursorSchema,
  feedDep,
  feedFactSchema,
  persistedReceiptSchema,
  workKey,
  type FeedDep,
  type FeedFact,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { tools } from "@pe/mcps/product-actions";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { fixtureDocumentKey } from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { feedResponse, publishDepFacts, publishFeedSources } from "../src/feed.ts";
import { raiseFactFloor } from "../src/host-facts.ts";
import { createPeRoutes } from "../src/pe-routes.ts";
import { actAs, human } from "./callers.ts";
import { bootHost } from "./real-server.ts";
import {
  hostFactsFixture,
  peDbFixture,
  removeTestRoot,
  seedJournal,
  workStoreFixture,
} from "./storage.ts";

vi.mock("../src/pe-revit-launch.ts", async (original) => ({
  ...(await original<typeof import("../src/pe-revit-launch.ts")>()),
  peRevitLauncher: () => ({ cmd: process.execPath, args: [] }),
}));
vi.mock("../src/engine/production.ts", async () => {
  const { Effect } = await import("effect");
  return { openHostEngine: () => Effect.never };
});

const uuid = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const document = fixtureDocumentKey("C:/Models/Feed.rvt");
const scope = bindWork("duct-systems", document);
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTestRoot(root);
});

/** The host's feed owners over one `pe.db`: the fact log, the Work door, and the publishing sources. */
async function feedHost() {
  const directory = await mkdtemp(join(tmpdir(), "pe-feed-"));
  roots.push(directory);
  const facts = hostFactsFixture(directory);
  const routes = createPeRoutes({
    registrations: [{ spec: tools.ducts.work }],
    store: workStoreFixture(directory),
    seq: () => facts.last,
    navigation: { documents: async () => [] },
  });
  let markChanged: (changed: readonly (typeof document)[]) => void = () => {};
  let readingChanged: (key: string, dep: FeedDep) => void = () => {};
  const stop = publishFeedSources(facts, {
    workspace: routes.workspace,
    marks: { subscribe: (listener) => ((markChanged = listener), () => {}) },
    readings: { watch: (listener) => ((readingChanged = listener), () => {}) },
  });
  const work = (patches?: unknown[], expectedRevision = 0) =>
    actAs(human, () =>
      routes.fetch(
        new Request(
          `http://host/pe/route-state/duct-systems${patches ? "/apply" : ""}?target=${encodeURIComponent(document)}`,
          patches
            ? {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ patches, expectedRevision, press: crypto.randomUUID() }),
              }
            : {},
        ),
      ),
    ).then((response) => response.json() as Promise<Record<string, unknown>>);
  /** One action receipt revision, committed as the journal commits it, then published. */
  const command = async (revision: number, state: Record<string, unknown>) => {
    await seedJournal(
      directory,
      [
        persistedReceiptSchema.parse({
          schema: 1,
          id: uuid(10 + revision),
          revision,
          at: "2026-12-08T10:00:00Z",
          stamp: null,
          join: { actionId: uuid(1), requestId: uuid(2) },
          body: {
            kind: "action",
            value: {
              id: "sync-1",
              key: "instances.sync",
              target: { kind: "host" },
              input: {},
              caller: human,
              basis: null,
              prepared: { state: "unprepared" },
              recovery: [],
              retirements: "none",
              startedAt: "2026-12-08T10:00:00Z",
              effects: [],
              claims: [],
              consumes: [],
              steps: [],
              ...state,
            },
          },
        }),
      ],
      revision === 1
        ? [
            [JSON.stringify(["action", "sync-1"]), uuid(1)],
            [JSON.stringify(["action-request", "sync-1"]), uuid(2)],
          ]
        : [],
    );
    facts.publish();
  };
  return {
    directory,
    facts,
    work,
    command,
    stop,
    markChanged: () => markChanged([document]),
    readingChanged: (key: string, dep: FeedDep) => readingChanged(key, dep),
  };
}

/** A reader of one `/feed` stream: frames as they arrive, parsed the way a browser's EventSource does. */
const openFeed = (facts: ReturnType<typeof hostFactsFixture>, query = "") => {
  const abort = new AbortController();
  return readFeed(
    feedResponse(facts, new Request(`http://host/feed${query}`, { signal: abort.signal })),
    abort,
  );
};
function readFeed(response: Response, abort: AbortController) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const next = async () => {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw Error("feed closed");
      buffer += chunk.value;
    }
    const [frame, ...rest] = buffer.split("\n\n");
    buffer = rest.join("\n\n");
    const field = (name: string) =>
      frame!
        .split("\n")
        .find((line) => line.startsWith(`${name}: `))
        ?.slice(name.length + 2);
    return { id: field("id"), event: field("event"), data: JSON.parse(field("data")!) as unknown };
  };
  const fact = async (): Promise<FeedFact> => {
    const frame = await next();
    expect(frame.event).toBe("fact");
    const parsed = feedFactSchema.parse(frame.data);
    expect(frame.id, "the SSE id is the fact's seq").toBe(String(parsed.seq));
    return parsed;
  };
  const cursor = async (event: "ping" | "gap") => {
    const frame = await next();
    expect(frame.event).toBe(event);
    return feedCursorSchema.parse(frame.data).seq;
  };
  return { response, fact, cursor, close: () => abort.abort() };
}

test("work.get returns the host fact seq, and it rises with every committed edit", async () => {
  const host = await feedHost();
  const first = await host.work();
  expect(first).toMatchObject({ revision: 0, seq: 0 });
  await host.work([{ path: ["workingPhase", "edit"], value: { value: "Existing" } }]);
  const second = await host.work();
  expect(second).toMatchObject({ revision: 1 });
  expect(second.seq).toBe(host.facts.last);
  expect(second.seq as number).toBeGreaterThan(first.seq as number);
  await host.work([{ path: ["workingPhase", "edit"], value: { value: "New" } }], 1);
  expect((await host.work()).seq as number).toBeGreaterThan(second.seq as number);
  host.stop();
});

test("/feed delivers a Work edit, a reading invalidation and command status live, in seq order", async () => {
  const host = await feedHost();
  const feed = openFeed(host.facts);
  expect(feed.response.headers.get("content-type")).toBe("text/event-stream");
  expect(await feed.cursor("ping"), "a stream without after starts at the newest fact").toBe(0);

  await host.work([{ path: ["workingPhase", "edit"], value: { value: "Existing" } }]);
  const edit = await feed.fact();
  expect(edit.event).toEqual({
    kind: "work",
    key: workKey(scope),
    revision: 1,
    dep: feedDep.work(workKey(scope)),
  });

  host.markChanged();
  const reading = await feed.fact();
  expect(reading.event).toEqual({
    kind: "reading",
    key: documentReadingKey(document),
    dep: feedDep.document(document),
  });

  // A saved capture that changed is named twice in one burst and published once, with its own dep.
  const saved = feedDep.capture("families-matrix", document);
  host.readingChanged(`families-matrix:${document}`, saved);
  host.readingChanged(`families-matrix:${document}`, saved);
  const cached = await feed.fact();
  expect(cached.event, "a stored reading carries the dep its store named").toEqual({
    kind: "reading",
    key: `families-matrix:${document}`,
    dep: saved,
  });
  expect(cached.seq).toBe(reading.seq + 1);

  await host.command(1, { state: "running" });
  const running = await feed.fact();
  expect(running.event).toEqual({
    kind: "command",
    id: "sync-1",
    key: "instances.sync",
    state: "running",
    held: null,
    dep: feedDep.shell,
  });
  const identity = { documentKey: document, origin: null };
  const refusal = { kind: "held", act: "synchronize", message: "Held, not done", identity };
  await host.command(2, {
    state: "failed",
    error: "Held, not done",
    status: 409,
    notDispatched: true,
    refusal,
  });
  const held = await feed.fact();
  expect(held.event).toMatchObject({ kind: "command", state: "failed", held: "Held, not done" });

  expect([edit.seq, reading.seq, running.seq, held.seq]).toEqual(
    [edit.seq, reading.seq, running.seq, held.seq].toSorted((a, b) => a - b),
  );
  expect(held.seq).toBe(host.facts.last);
  feed.close();
  host.stop();
});

test("/feed?after=<seq> resumes after the reader's cursor without repeating or missing a fact", async () => {
  const host = await feedHost();
  const live = openFeed(host.facts);
  await live.cursor("ping");
  await host.work([{ path: ["workingPhase", "edit"], value: { value: "Existing" } }]);
  const first = await live.fact();
  live.close();
  // Committed while no stream is open.
  await host.work([{ path: ["workingPhase", "edit"], value: { value: "New" } }], 1);

  const resumed = openFeed(host.facts, `?after=${first.seq}`);
  expect(await resumed.cursor("ping")).toBe(first.seq);
  const second = await resumed.fact();
  expect(second.seq).toBeGreaterThan(first.seq);
  expect(second.event).toMatchObject({ kind: "work", key: workKey(scope), revision: 2 });
  // The same stream then carries what is published after the replay.
  await host.work([{ path: ["workingPhase", "edit"], value: { value: "Newer" } }], 2);
  expect((await resumed.fact()).event).toMatchObject({ kind: "work", revision: 3 });
  resumed.close();

  const header = feedResponse(
    host.facts,
    new Request("http://host/feed", { headers: { "last-event-id": String(first.seq) } }),
  );
  expect(await header.body!.getReader().read()).toMatchObject({ done: false });
  expect(feedResponse(host.facts, new Request("http://host/feed?after=nope")).status).toBe(400);
  host.stop();
});

test("/feed answers gap when the host no longer holds the facts after the reader's cursor", async () => {
  const host = await feedHost();
  for (const revision of [0, 1, 2])
    await host.work(
      [{ path: ["workingPhase", "edit"], value: { value: `r${revision}` } }],
      revision,
    );
  const last = host.facts.last;
  // Retention drops the two oldest facts and raises the floor past them.
  const { hostFact } = peDbSchema;
  peDbFixture(host.directory).transaction("test.retain", (tx) =>
    raiseFactFloor(
      tx,
      tx
        .delete(hostFact)
        .where(lte(hostFact.seq, last - 1))
        .returning({ seq: hostFact.seq })
        .all(),
    ),
  );
  expect(host.facts.floor).toBe(last);

  const behind = openFeed(host.facts, "?after=0");
  expect(await behind.cursor("gap"), "the reader re-reads its snapshots and continues here").toBe(
    last,
  );
  await host.work([{ path: ["workingPhase", "edit"], value: { value: "after" } }], 3);
  expect((await behind.fact()).event).toMatchObject({ kind: "work", revision: 4 });
  behind.close();

  // A reader at the floor's edge missed nothing; one ahead of the log (a discarded pe.db) did.
  const edge = openFeed(host.facts, `?after=${last - 1}`);
  expect(await edge.cursor("ping")).toBe(last - 1);
  edge.close();
  const ahead = openFeed(host.facts, `?after=${host.facts.last + 50}`);
  expect(await ahead.cursor("gap")).toBe(host.facts.last);
  ahead.close();
  host.stop();
});

test("the booted host serves /feed and work.get seq over real HTTP", async () => {
  const host = await bootHost();
  try {
    const headers = { [HOST_CONTEXT_HEADER]: host.terminal, "content-type": "application/json" };
    const work = `${host.base}/pe/route-state/duct-systems`;
    const snapshot = (await (await fetch(`${work}?target=feed`, { headers })).json()) as {
      revision: number;
      seq: number;
    };
    expect(snapshot.revision).toBe(0);
    const abort = new AbortController();
    const feed = readFeed(
      await fetch(`${host.base}/feed?after=${snapshot.seq}`, { headers, signal: abort.signal }),
      abort,
    );
    expect(feed.response.status).toBe(200);
    expect(await feed.cursor("ping")).toBe(snapshot.seq);
    const applied = await fetch(`${work}/apply?target=feed`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        patches: [{ path: ["workingPhase", "edit"], value: { value: "Existing" } }],
        expectedRevision: 0,
        press: crypto.randomUUID(),
      }),
    });
    expect(await applied.json()).toMatchObject({ ok: true, revision: 1 });
    let fact = await feed.fact();
    while (fact.event.kind !== "work") fact = await feed.fact();
    expect(fact.event).toEqual({
      kind: "work",
      key: workKey(bindWork("duct-systems", documentKeySchema.parse("feed"))),
      revision: 1,
      dep: feedDep.work(workKey(bindWork("duct-systems", documentKeySchema.parse("feed")))),
    });
    expect(fact.seq).toBeGreaterThan(snapshot.seq);
    feed.close();
  } finally {
    await host.close();
  }
}, 60_000);

test("a document-targeted command's fact names that document's receipts; a host one moves the shell", async () => {
  const host = await feedHost();
  const feed = openFeed(host.facts);
  await feed.cursor("ping");
  await host.command(1, { state: "running", target: { kind: "document", key: document } });
  expect((await feed.fact()).event).toMatchObject({
    kind: "command",
    dep: feedDep.receipts(document),
  });
  await host.command(2, { state: "running" });
  expect((await feed.fact()).event).toMatchObject({ kind: "command", dep: feedDep.shell });
  feed.close();
  host.stop();
});

/** The dep facts one source published, in seq order, once every burst has landed. */
async function depFactsOf(
  facts: ReturnType<typeof hostFactsFixture>,
  after: number,
  publisher: { close(): void },
) {
  await facts.flush();
  publisher.close();
  await facts.flush();
  return facts
    .read(after)
    .entries.flatMap(({ event }) => (event.kind === "reading" ? [event.key] : []));
}

test("every cause invalidations.ts hears but no fact named is published as a dep fact", async () => {
  const host = await feedHost();
  type Notify = () => void;
  let file: (name: string) => void = () => {};
  let tier: (tier: "user" | "project" | "firm", owner: string) => void = () => {};
  let session: Notify = () => {};
  const facts = publishDepFacts(host.facts, {
    files: (changed) => ((file = changed), () => {}),
    settings: (changed) => ((tier = changed), () => {}),
    peaSessions: (changed) => ((session = changed), () => {}),
  });
  const after = host.facts.last;
  file("firm");
  file("takeoffs");
  tier("user", "fans");
  tier("project", "fans");
  // One burst publishes each dep once.
  tier("user", "fans");
  session();
  // A shell-log fact (an action receipt) moves `shell` after its own row commits.
  await host.command(1, { state: "running" });
  const published = await depFactsOf(host.facts, after, facts);
  expect(published.toSorted()).toEqual(
    [
      feedDep.settings("firm", "fans"),
      feedDep.home("takeoffs"),
      feedDep.settings("user", "fans"),
      feedDep.settings("project", "fans"),
      feedDep.shell,
    ].toSorted(),
  );
  const entries = host.facts.read(after).entries;
  const receipt = entries.findIndex(({ event }) => event.kind === "receipt");
  const shell = entries.findIndex(({ event }) => event.kind === "reading" && event.key === "shell");
  expect(receipt, "the receipt commits before the shell fact it moves").toBeLessThan(shell);
  host.stop();
});

test("an action receipt alone moves `shell`", async () => {
  // Mutant (P10d): drop the receipt subscription; only a Pea session change then moves `shell`.
  const host = await feedHost();
  const facts = publishDepFacts(host.facts, {});
  const after = host.facts.last;
  await host.command(1, { state: "running" });
  expect(await depFactsOf(host.facts, after, facts)).toEqual([feedDep.shell]);
  host.stop();
});

test("a Machine revision publishes `machine`; a bare sample does not", async () => {
  const host = await feedHost();
  const listeners = new Set<(clock: { revision: number; sample: number }) => void>();
  const facts = publishDepFacts(host.facts, {
    machine: (accept) => (listeners.add(accept), () => listeners.delete(accept)),
  });
  const stamp = (revision: number, sample: number) =>
    [...listeners].forEach((accept) => accept({ revision, sample }));
  const after = host.facts.last;
  stamp(1, 1);
  stamp(1, 2);
  expect(await depFactsOf(host.facts, after, { close() {} })).toEqual([]);
  stamp(2, 3);
  expect(await depFactsOf(host.facts, after, facts)).toEqual([feedDep.machine]);
  expect(listeners.size, "closing stops every Machine listener").toBe(0);
  host.stop();
});

test("a Machine race publishes one `machine` fact on the next sample, then stops listening", async () => {
  const host = await feedHost();
  const listeners = new Set<(clock: { revision: number; sample: number }) => void>();
  const facts = publishDepFacts(host.facts, {
    machine: (accept) => (listeners.add(accept), () => listeners.delete(accept)),
  });
  const stamp = (sample: number) =>
    [...listeners].forEach((accept) => accept({ revision: 1, sample }));
  const after = host.facts.last;
  stamp(1);
  expect(listeners.size, "no race: only the revision watch listens").toBe(1);
  facts.raced();
  facts.raced();
  expect(listeners.size, "two races wait on one sample").toBe(2);
  stamp(1);
  stamp(1);
  expect(listeners.size, "the sample it saw first is not a retry").toBe(2);
  stamp(2);
  expect(listeners.size).toBe(1);
  expect(await depFactsOf(host.facts, after, facts)).toEqual([feedDep.machine]);
  host.stop();
});
