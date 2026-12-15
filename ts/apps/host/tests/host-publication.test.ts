import { mkdtempSync, rmSync, unlinkSync, writeFileSync, symlinkSync } from "node:fs";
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
import { expect, onTestFinished, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { feedResponse } from "../src/feed.ts";
import { HostFacts, importOccurrences, occurrenceSchema } from "../src/host-facts.ts";
import { actionDrainer } from "../src/receipt-export.ts";
import { projectShellTimeline } from "../src/reads/shell-timeline.ts";
import { occurrenceScan } from "../src/session-inventory.ts";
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

function history() {
  const root = mkdtempSync(join(tmpdir(), "pe-history-"));
  const path = join(root, "state", "pe.db");
  let db = openPeDb(path);
  let facts = new HostFacts(() => db, Date.now);
  async function close() {
    await facts.close();
    db.close();
  }
  onTestFinished(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    db,
    facts,
    async restart() {
      await close();
      db = openPeDb(path);
      facts = new HostFacts(() => db, Date.now);
      return facts;
    },
    warnings: () =>
      projectShellTimeline(documentKeySchema.parse("elsewhere"), [], facts.read(0).entries, [], {
        root,
        gap: facts.historyGap,
      }).events,
  };
}

function confirmed(facts: HostFacts, size: number) {
  const rows = Array.from({ length: size }, gappedSync);
  const ids = rows.map((row) => row.Id);
  facts.importNative(rows, ids);
  return ids;
}

test.each([2, 63, 64])("a confirmed burst of %i expiries stays quiet", (size) => {
  const { facts, warnings } = history();
  const anchor = confirmed(facts, 1);
  facts.importNative([], [], { count: 1, ids: anchor });
  facts.importNative([], [], { count: size + 1, ids: [...confirmed(facts, size), ...anchor] });
  expect(facts.historyGap).toBeNull();
  expect(facts.last).toBe(size + 1);
  expect(warnings()).toEqual([]);
});

test("late imports without a marker update retire only their own warnings", () => {
  const { facts, warnings } = history();
  const [a, b, c] = [gappedSync(), gappedSync(), gappedSync()];
  const marker = { count: 3, ids: [c.Id, b.Id, a.Id] };
  facts.importNative([], [], marker);
  facts.importNative([a], []);
  expect(facts.last).toBe(3);
  expect(warnings()[0]?.detail).toContain(c.Id);
  expect(warnings()[0]?.detail).toContain("1 more unconfirmed");
  facts.importNative([c], [], marker);
  expect(warnings()[0]?.detail).toContain(b.Id);
  facts.importNative([b], []);
  expect(warnings()).toEqual([]);
});

test.each([1, 2])(
  "after two full bursts and restart, late imports reconcile %i missing IDs",
  async (size) => {
    const h = history();
    const initial = confirmed(h.facts, 1);
    h.facts.importNative([], [], { count: 1, ids: initial });
    const missing = Array.from({ length: size }, gappedSync);
    let marker = { count: 1 + size, ids: [...missing.map((row) => row.Id), ...initial] };
    h.facts.importNative([], [], marker);
    for (let i = 0; i < 2; i++) {
      marker = { count: marker.count + 64, ids: [...confirmed(h.facts, 64), marker.ids[0]!] };
      h.facts.importNative([], [], marker);
    }
    const cursor = h.facts.last;
    const facts = await h.restart();
    facts.importNative([], [], marker);
    expect(facts.last).toBe(cursor);
    for (const row of missing) {
      const warning = h.warnings();
      expect(warning).toHaveLength(1);
      expect(warning[0]).toMatchObject({
        kind: "history-gap",
        scope: { machine: true },
        actor: null,
        target: null,
      });
      expect(warning[0]?.detail).toContain(row.Id);
      expect(warning[0]?.detail).toContain("no retained import confirmation");
      expect(warning[0]?.detail).toContain("Affected documents unknown");
      expect(warning[0]?.detail).not.toContain("unknown extent");
      const before = facts.last;
      facts.importNative([row], []);
      expect(facts.read(before).entries.at(-1)?.event).toMatchObject({
        kind: "reading",
        dep: feedDep.shell,
      });
    }
    expect(facts.historyGap).toBeNull();
    expect(h.warnings()).toEqual([]);
  },
);

test("overflow retains 65 identities and only qualitative uncertainty once identity is gone", async () => {
  const h = history();
  const rows = Array.from({ length: 66 }, gappedSync);
  const ids = rows.map((row) => row.Id);
  h.facts.importNative([], [], { count: 2, ids: ids.slice(-2) });
  h.facts.importNative([], [], { count: 66, ids: ids.slice(0, 65) });
  const state = h.db.db
    .select()
    .from(peDbSchema.kv)
    .all()
    .filter((row) => row.key === "document-expiry");
  expect(state).toHaveLength(1);
  expect(JSON.parse(state[0]!.value).unresolved).toEqual(ids.slice(0, 65));
  const facts = await h.restart();
  facts.importNative(rows.slice(0, 65), []);
  const detail = h.warnings()[0]?.detail;
  expect(detail).toContain("Older expired occurrences");
  expect(detail).not.toMatch(/unknown extent|[0-9]/);
  facts.importNative(rows.slice(-1), []);
  expect(h.warnings()[0]?.detail).toBe(detail);
});

test.each([
  [10, 15, 15],
  [10, 74, 64],
  [10, 74, 65],
  [65, 66, 1],
  [65, 129, 64],
  [65, 129, 65],
  [10, 9, 9],
])("reset from %i to %i with %i confirmed IDs cannot certify continuity", (start, count, size) => {
  const { facts, warnings } = history();
  facts.importNative([], [], { count: start, ids: confirmed(facts, start) });
  expect(facts.historyGap).toBeNull();
  facts.importNative([], [], { count, ids: confirmed(facts, size) });
  expect(warnings()[0]?.detail).toContain("unknown extent");
  expect(warnings()[0]?.detail).not.toContain("confirmation");
});

const emptyId = "00000000-0000-0000-0000-000000000000";

function spool() {
  const h = history();
  const marker = join(h.root, "expired");
  return {
    ...h,
    marker,
    scan: occurrenceScan(h.root, h.facts),
    file(order: number, entry = gappedSync()) {
      const path = join(h.root, `${String(order).padStart(19, "0")}-${entry.Id}.json`);
      writeFileSync(path, JSON.stringify(entry));
      return { path, id: entry.Id };
    },
    expire(count: number | string, ...ids: string[]) {
      const window = [...ids, ...Array<string>(65 - ids.length).fill(emptyId)];
      writeFileSync(marker, [String(count).padStart(16, "0"), ...window].join("|"));
    },
    confirmations: () =>
      new Set(
        h.db.db
          .select()
          .from(peDbSchema.kv)
          .all()
          .filter((r) => r.ns === "document-occurrence")
          .map((r) => r.key),
      ),
    age: () => h.db.db.delete(peDbSchema.hostFact).run(),
  };
}

effectTest("an overfull spool keeps aged confirmations until trimming settles", () =>
  Effect.gen(function* () {
    const s = spool();
    const oldest = s.file(1);
    const stale = s.file(2);
    yield* s.scan;
    s.age();
    unlinkSync(stale.path);
    for (let i = 3; i <= 1026; i++) s.file(i);
    yield* s.scan;
    expect(s.confirmations().has(oldest.id)).toBe(true);
    expect(s.confirmations().has(stale.id)).toBe(true);
    unlinkSync(oldest.path);
    s.expire(1, oldest.id);
    yield* s.scan;
    expect(s.warnings()).toEqual([]);
    expect(s.confirmations().has(oldest.id)).toBe(true);
    expect(s.confirmations().has(stale.id)).toBe(false);
  }),
);

effectTest("overfull scans start with the oldest and read at most 1024 before resuming", () =>
  Effect.gen(function* () {
    const s = spool();
    const files = Array.from({ length: 1026 }, (_, i) => s.file(i));
    yield* s.scan;
    expect(s.confirmations()).toEqual(new Set(files.slice(0, 1024).map((f) => f.id)));
    yield* s.scan;
    expect(s.confirmations().size).toBe(1026);
    expect(s.facts.last).toBe(1026);
  }),
);

effectTest("a full page of unreadable files cannot starve the next occurrence", () =>
  Effect.gen(function* () {
    const s = spool();
    for (let i = 0; i < 1024; i++) writeFileSync(s.file(i).path, "torn");
    const newest = s.file(1024);
    yield* s.scan;
    expect(s.facts.last).toBe(0);
    yield* s.scan;
    expect(s.confirmations()).toEqual(new Set([newest.id]));
  }),
);

effectTest(
  "a published but unsettled expiry protects the first deletion through another import",
  () =>
    Effect.gen(function* () {
      const s = spool();
      const a = s.file(1),
        b = s.file(2);
      yield* s.scan;
      s.age();
      unlinkSync(a.path);
      s.expire(2, b.id, a.id);
      s.file(3);
      yield* s.scan;
      expect(s.facts.historyGap).toBeFalsy();
      expect(
        s.db.db
          .select()
          .from(peDbSchema.kv)
          .all()
          .some((row) => row.key === "document-expiry"),
      ).toBe(false);
      expect(s.confirmations().has(a.id)).toBe(true);
      unlinkSync(b.path);
      yield* s.scan;
      expect(s.warnings()).toEqual([]);
      expect(s.confirmations().has(a.id)).toBe(true);
      expect(s.confirmations().has(b.id)).toBe(true);
    }),
);

effectTest.skipIf(process.platform === "win32", "permission to create dangling symlinks")(
  "a transient ENOENT opening a listed marker defers pruning",
  () =>
    Effect.gen(function* () {
      const s = spool();
      const a = s.file(1);
      yield* s.scan;
      s.age();
      unlinkSync(a.path);
      symlinkSync(join(s.root, "missing"), s.marker);
      s.file(2);
      yield* s.scan;
      expect(s.confirmations().has(a.id)).toBe(true);
      expect(s.warnings()).toEqual([]);
      unlinkSync(s.marker);
      s.expire(1, a.id);
      yield* s.scan;
      expect(s.warnings()).toEqual([]);
    }),
);

for (const damage of ["truncated", "interior padding", "signed count", "overstated slots"]) {
  effectTest(`corrupt marker warns immediately without pruning on ${damage}`, () =>
    Effect.gen(function* () {
      const s = spool();
      const a = s.file(1);
      yield* s.scan;
      s.age();
      unlinkSync(a.path);
      if (damage === "truncated") writeFileSync(s.marker, "torn");
      if (damage === "interior padding") s.expire(3, a.id, emptyId, crypto.randomUUID());
      if (damage === "signed count") s.expire("+000000000000001", a.id);
      if (damage === "overstated slots") s.expire(1, a.id, crypto.randomUUID());
      s.file(2);
      yield* s.scan;
      expect(s.warnings()[0]?.detail).toContain("unknown extent");
      expect(s.warnings()[0]?.detail).not.toContain("confirmation");
      expect(s.confirmations().has(a.id)).toBe(true);
      const cursor = s.facts.last;
      yield* s.scan;
      expect(s.facts.last).toBe(cursor);
      s.expire(1, a.id);
      yield* s.scan;
      expect(s.warnings()[0]?.detail).toContain("unknown extent");
      expect(s.warnings()[0]?.detail).not.toContain("confirmation");
    }),
  );
}

effectTest("losing a trailing identity at the same count and newest ID breaks continuity", () =>
  Effect.gen(function* () {
    const s = spool();
    const [a, b] = confirmed(s.facts, 2);
    s.expire(2, a, b);
    yield* s.scan;
    expect(s.warnings()).toEqual([]);
    s.expire(2, a);
    yield* s.scan;
    expect(s.warnings()[0]?.detail).toContain("unknown extent");
  }),
);

effectTest("the same newest ID with a changed counter is still checked", () =>
  Effect.gen(function* () {
    const s = spool();
    const a = s.file(1);
    yield* s.scan;
    unlinkSync(a.path);
    s.expire(1, a.id);
    yield* s.scan;
    expect(s.warnings()).toEqual([]);
    s.expire(2, a.id);
    yield* s.scan;
    expect(s.warnings()[0]?.detail).toContain("unknown extent");
  }),
);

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
    const burst = Array.from({ length: 64 }, gappedSync);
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
    expect(unknown[0]?.detail).not.toContain("confirmation");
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
