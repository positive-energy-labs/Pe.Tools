import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentKeySchema, feedDep } from "@pe/host-contracts/agent";
import {
  ActionJournal,
  AuthorityDb,
  hostCoreLayer,
  RequestIdentity,
  writer,
  type Command,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import {
  applyEmbeddedMigrations,
  openSqliteDatabase,
  PE_DB_MIGRATIONS,
  openPeDb,
  peDbSchema,
} from "@pe/host-internal/sqlite";
import { Context, Effect, Layer } from "effect";
import { expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { feedResponse } from "../src/feed.ts";
import { HostFacts, importOccurrences, occurrenceSchema } from "../src/host-facts.ts";
import { actionDrainer } from "../src/receipt-export.ts";
import { projectShellTimeline } from "../src/reads/shell-timeline.ts";
import { effectTest } from "./effect-test.ts";

const gappedSync = () =>
  occurrenceSchema.parse({
    Id: crypto.randomUUID(),
    At: new Date().toISOString(),
    DocumentKey: "local",
    OpenId: "opening",
    Fence: null,
    Action: "document-sync",
    Status: "succeeded",
    Outcome: "succeeded",
    Source: "central",
    ContentId: "0".repeat(64),
    Sha256: "a".repeat(64),
    Bytes: 234,
    CollectMs: 2,
    StoreMs: 5,
    Gaps: [["0", "9223372036854775807"]],
    ChangedElements: null,
    IdsSample: ["4"],
    RequestId: null,
    RequestIds: [crypto.randomUUID()],
    Error: null,
    Synchronizer: "local-user",
  });

test("a sync with observation gaps rejects even a zero change count", () => {
  const valid = gappedSync();
  expect(occurrenceSchema.safeParse({ ...valid, ChangedElements: 0 }).success).toBe(false);
});

test("a lifecycle row claiming a native opening without its native record is dropped on read", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-lifecycle-"));
  const db = openPeDb(join(root, "state", "pe.db"));
  const facts = new HostFacts(() => db, Date.now);
  try {
    const document = documentKeySchema.parse("local");
    const arrival = {
      kind: "document-lifecycle",
      action: "inventory-arrived",
      document,
      next: document,
      lifetime: "opening",
    } as const;
    await facts.appendAll([arrival]);
    db.transaction("test.missing-native", (tx) =>
      tx
        .insert(peDbSchema.hostFact)
        .values({
          kind: arrival.kind,
          payloadJson: JSON.stringify({ ...arrival, action: "document-opened" }),
          createdMs: Date.now(),
        })
        .run(),
    );
    expect(facts.last).toBe(2);
    expect(facts.read(0).entries.map(({ event }) => event)).toEqual([arrival]);
  } finally {
    await facts.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("sync delivery is atomic, idempotent after feed expiry and independent of content identity", () => {
  const store = openSqliteDatabase({ path: ":memory:" });
  try {
    applyEmbeddedMigrations(store.raw, PE_DB_MIGRATIONS);
    const first = gappedSync();
    const second = { ...first, Id: crypto.randomUUID() };
    const deliver = (events: (typeof first)[]) =>
      store.db.transaction((tx) =>
        importOccurrences(tx, events, [first.Id, second.Id], Date.now()),
      );
    const facts = () => store.db.select().from(peDbSchema.hostFact).all();
    expect(() => deliver([first, { ...second, Outcome: "failed" }])).toThrow();
    expect(facts()).toHaveLength(0);
    expect(deliver([first, first, second])).toHaveLength(2);
    expect(facts()).toHaveLength(2);
    store.db.delete(peDbSchema.hostFact).run();
    expect(deliver([second, first])).toHaveLength(0);
    expect(facts()).toHaveLength(0);
    store.db.transaction((tx) => importOccurrences(tx, [], [], Date.now()));
    expect(
      store.db
        .select()
        .from(peDbSchema.kv)
        .all()
        .filter((row) => row.ns === "document-occurrence"),
    ).toHaveLength(0);
  } finally {
    store.close();
  }
});

test("online expiry burst between reads of a fully imported spool raises no history warning", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-burst-"));
  const db = openPeDb(join(root, "state", "pe.db"));
  const facts = new HostFacts(() => db, Date.now);
  try {
    const z = gappedSync(),
      a = gappedSync(),
      b = gappedSync();
    facts.importNative([z, a, b], [z.Id, a.Id, b.Id]);
    facts.importNative([], [a.Id, b.Id], { count: 1, ids: [z.Id] });
    facts.importNative([], [], { count: 3, ids: [b.Id, a.Id, z.Id] });
    const document = documentKeySchema.parse("other");
    const { events } = projectShellTimeline(document, [], facts.read(0).entries, [], {
      root,
      gap: facts.historyGap,
    });
    expect(events).toEqual([]);
    expect(facts.last).toBe(3);
    // Exactly one full ring still accounts for every expiry, even with no overlap.
    const burst = Array.from({ length: 64 }, gappedSync);
    const ids = burst.map((e) => e.Id);
    facts.importNative(burst, ids);
    facts.importNative([], [], { count: 67, ids });
    expect(facts.historyGap).toBeNull();
  } finally {
    await facts.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("known losses resolve only after all visible expiries are accounted for", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-lost-"));
  const db = openPeDb(join(root, "state", "pe.db"));
  const facts = new HostFacts(() => db, Date.now);
  try {
    const [a, b, c] = [gappedSync(), gappedSync(), gappedSync()];
    facts.importNative([c], [c.Id]);
    const window = { count: 3, ids: [c.Id, b.Id, a.Id] };
    facts.importNative([], [], window);
    expect(facts.historyGap).toMatchObject({ discontinuity: false, unacknowledged: b.Id });
    facts.importNative([b], [], window);
    expect(facts.historyGap).toMatchObject({ discontinuity: false, unacknowledged: a.Id });
    const before = facts.last;
    facts.importNative([a], [], window);
    expect(facts.historyGap).toBeNull();
    expect(facts.last).toBe(before + 2);
    expect(facts.read(before).entries.at(-1)?.event).toMatchObject({
      kind: "reading",
      dep: feedDep.shell,
    });
    const lost = crypto.randomUUID();
    facts.importNative([], [], { count: 4, ids: [lost, ...window.ids] });
    const burst = Array.from({ length: 64 }, gappedSync);
    const ids = burst.map((e) => e.Id);
    facts.importNative(burst, ids);
    facts.importNative([], [], { count: 67, ids: [...ids.slice(1), lost] });
    expect(facts.historyGap?.unacknowledged).toBe(lost);
    facts.importNative([], [], { count: 68, ids });
    expect(facts.historyGap).toBeNull();
  } finally {
    await facts.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("expiry acknowledgements survive restart without hiding later losses or inventing document events", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-expiry-"));
  const path = join(root, "state", "pe.db");
  let db = openPeDb(path);
  let facts = new HostFacts(() => db, Date.now);
  const events = (document: string) =>
    projectShellTimeline(documentKeySchema.parse(document), [], facts.read(0).entries, [], {
      root,
      gap: facts.historyGap,
    }).events;
  try {
    const a = gappedSync();
    const b = gappedSync();
    const c = gappedSync();
    facts.importNative([a, b, c], [a.Id, b.Id, c.Id]);
    facts.importNative([], [b.Id, c.Id], { count: 1, ids: [a.Id] });
    expect(events("elsewhere")).toEqual([]);
    const burst = Array.from({ length: 63 }, gappedSync);
    const ids = [b.Id, ...burst.map((e) => e.Id)];
    facts.importNative(burst, [...ids, c.Id]);
    const skipped = { count: 66, ids };
    facts.importNative([], [c.Id], skipped);
    const unknown = events("elsewhere");
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toMatchObject({
      kind: "history-gap",
      scope: { machine: true },
      lane: "machine",
      actor: null,
      target: null,
      source: { owner: "machine" },
    });
    expect(unknown[0]?.detail).toContain("unknown extent");
    expect(unknown[0]?.detail).not.toContain("Unacknowledged");
    const cursor = facts.last;
    await facts.close();
    db.close();
    db = openPeDb(path);
    facts = new HostFacts(() => db, Date.now);
    facts.importNative([], [c.Id], skipped);
    expect(facts.last).toBe(cursor);
    expect(events("elsewhere")).toEqual(unknown);
    const lost = crypto.randomUUID();
    let current = skipped;
    const advance = (id: string) =>
      (current = { count: current.count + 1, ids: [id, ...current.ids.slice(0, -1)] });
    facts.importNative([], [c.Id], advance(lost));
    const warning = events("elsewhere");
    expect(warning).toHaveLength(1);
    expect(warning[0]?.detail).toContain(lost);
    expect(warning[0]?.detail).toContain("unknown extent");
    facts.importNative([], [], advance(c.Id));
    expect(events("elsewhere")).toEqual(warning);
    const later = crypto.randomUUID();
    facts.importNative([], [], advance(later));
    expect(events("elsewhere")[0]?.detail).toContain(later);
    expect(events("local").filter((e) => e.kind === "history-gap")).toEqual(events("elsewhere"));
  } finally {
    await facts.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the tail delivers startup commits in order, protects export, bounds replay and closes streams after final flush", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-facts-"));
  const db = openPeDb(join(root, "pe.db"));
  let cursor = 0;
  const facts = new HostFacts(() => db, Date.now, undefined, {
    page: 2,
    retainFacts: 3,
    receiptCursor: () => cursor,
  });
  const read = (key: string) => ({ kind: "reading", key, dep: feedDep.shell }) as const;
  const connect = (after: number) =>
    feedResponse(facts, new Request("http://pe/feed?after=" + after));
  try {
    const seen: number[] = [];
    facts.subscribe(({ seq }) => {
      seen.push(seq);
      if (seq === 1) facts.append(read("listener"));
    });
    db.transaction("core.write", (tx) =>
      tx
        .insert(peDbSchema.hostFact)
        .values(
          Array.from({ length: 5 }, (_, i) => ({
            kind: "reading",
            payloadJson: JSON.stringify(read(String(i))),
            createdMs: Date.now(),
          })),
        )
        .run(),
    );
    await facts.flush();
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
    expect(facts.floor).toBe(1);
    cursor = 6;
    await facts.appendAll([read("seven"), read("eight")]);
    await facts.flush();
    expect(facts.floor).toBe(6);
    const gap = connect(0);
    const replay = connect(5);
    const slow = connect(8);
    await facts.appendAll([read("x".repeat(4 * 1024 * 1024))]);
    await facts.flush();
    // Closing on backpressure is observable before host shutdown.
    expect((await slow.text()).match(/^id: \d+/gm)).toEqual(["id: 9"]);
    const final = connect(9);
    facts.append(read("last"));
    await facts.close();
    expect(await gap.text()).toContain('event: gap\ndata: {"seq":8}');
    expect((await replay.text()).match(/^id: \d+/gm)).toEqual(["id: 6", "id: 7", "id: 8", "id: 9"]);
    expect(await final.text()).toContain("id: 10");
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  } finally {
    await facts.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

effectTest(
  "export drains only terminal recognized actions admitted after boot, with the journal's durable join",
  () =>
    Effect.gen(function* () {
      const ctx = yield* Layer.build(
        hostCoreLayer().pipe(Layer.provideMerge(createInMemoryTestLayer().layer)),
      );
      const db = Context.get(ctx, AuthorityDb);
      const journal = Context.get(ctx, ActionJournal);
      const human = {
        requestId: crypto.randomUUID(),
        caller: { kind: "human", via: "cli" },
        readOnly: false,
      } as const;
      const run = (id: string, key = "host.ops.catalog") =>
        Effect.gen(function* () {
          const command: Command<null, null> = {
            key,
            bind: () =>
              Effect.succeed({
                target: { kind: "host" },
                claims: [],
                consumes: [],
                footprint: [],
                prepared: null,
              }),
            run: () => Effect.succeed({ result: true }),
          };
          const receipt = yield* journal.execute(command, null, yield* writer(human), {
            id,
            wait: true,
          });
          expect(receipt.state).toBe("succeeded");
        }).pipe(
          Effect.provide(ctx),
          Effect.provideService(RequestIdentity, human),
          Effect.provide(FeedDepsNoopLayer),
        );
      yield* run("before");
      const boot = yield* db.read((tx) => tx.select().from(peDbSchema.command).get()!.firstSeq);
      const events: Record<string, unknown>[] = [];
      const drainer = actionDrainer(
        db,
        boot,
        {
          installId: crypto.randomUUID(),
          processSessionId: crypto.randomUUID(),
          component: "host",
          lane: "dev",
          version: "dev",
          build: "dev",
          commit: "a".repeat(40),
        },
        (event) => events.push(event.properties),
      );
      yield* run("unknown", "test.unknown");
      yield* run("after");
      yield* drainer.drainActions();
      yield* drainer.drainActions();
      const kv = yield* db.read((tx) => tx.select().from(peDbSchema.kv).all());
      const opaque = (kind: string) =>
        kv.find((row) => row.ns === "opaque" && row.key === JSON.stringify([kind, "after"]))?.value;
      expect(opaque("action")).toBeTruthy();
      expect(opaque("action-request")).toBeTruthy();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        op: "host.ops.catalog",
        outcome: "succeeded",
        action_id: opaque("action"),
        request_id: opaque("action-request"),
      });
      expect(drainer.actionCursor()).toBeGreaterThan(boot);
    }),
);
