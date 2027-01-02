import { shellActivity } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  AuthorityDb,
  identify,
  ReadDoor,
  RequestIdentity,
  type RequestIdentityValue,
} from "@pe/host-core";
import { sharedPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { adoptTerminalContext } from "@pe/product-catalog/node/host-config";
import { contextFetch } from "@pe/runtime/context";
import { Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { ActivityHistory } from "../src/activity.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { desktopPeDbPath, resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { HostFacts } from "../src/host-facts.ts";
import { mintContext, retireContext, writeTerminalContext } from "../src/page-identity.ts";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { activityReader, peaRows, type PeaTurns } from "../src/reads/shell-activity.ts";
import {
  activityExportPath,
  createReceiptExport,
  writeActivityExport,
} from "../src/receipt-export.ts";
import { RevitObservations } from "../src/revit-observations.ts";
import { storeObserved } from "../src/observed.ts";
import { importSyncSpool } from "../src/sync-handoff.ts";
import { SYNC_SOURCE } from "../src/sync-store.ts";
import { effectTest } from "./effect-test.ts";
import { settle } from "./settle.ts";
import { bootSpaceHost } from "./space-host.ts";
import {
  basis,
  digestOf,
  landCapture,
  local1,
  local2,
  spool,
  wall,
} from "./sync-spool-fixtures.ts";

const fromMs = 1_800_000_000_000;
const window = { fromMs, toMs: fromMs + 60000 };
const owner: RequestIdentityValue = {
  caller: { kind: "human", via: "cli" },
  requestId: randomUUID(),
  readOnly: false,
};
const title = "private-" + randomUUID();
const processId = { pid: 18, processStartMs: fromMs - 20000 };
const app = { ...processId, kind: "foreground", app: "Revit", title };
const target = { key: local1, fence: basis(1).fence };

test("the Host uses the live Tray cutoff and checks CLI issuance", async ({ onTestFinished }) => {
  const host = await bootSpaceHost({
    stateRoot: mkdtempSync(join(tmpdir(), "pe-terminal-")),
    recordActivity: true,
    doc: target.key,
    fence: target.fence,
    sessions: false,
    reply: () => null,
  });
  onTestFinished(async () => {
    delete process.env[HOST_CONTEXT_VARIABLE];
    await host.close();
  });
  const other = mintContext({ kind: "human", via: "cli" });
  const terminal = writeTerminalContext(host.stateDir, resolveDesktopHostConfig().serviceName);
  const path = "/pe/reads/value";
  const toMs = Date.now();
  const args = { fromMs: toMs - 10000, toMs };
  const body = { read: shellActivity.key, args };
  const read = () =>
    contextFetch(host.baseUrl + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    await adoptTerminalContext();
    const sample = tray(host.activity!, args.fromMs);
    const foreground = { ...app, processStartMs: args.fromMs - 1000 };
    sample(0, foreground);
    sample(5000, foreground);
    sample(10000, foreground, 5000);
    const local = await read();
    expect(local.status).toBe(200);
    expect(shellActivity.data.parse((await local.json()).value)).toMatchObject({
      ...args,
      asOfMs: toMs,
      coverage: { trayCutoffMs: toMs - 5000, foregroundMs: 5000, unknownMs: 5000 },
    });
    const ordinary = await host.http(path, body, other);
    expect(ordinary.status).toBe(200);
    expect(ordinary.text).toContain(title);
  } finally {
    terminal.retire();
    retireContext(other);
  }
  const retired = await read();
  expect(retired.status).toBe(403);
  expect(retired.headers.get("x-pe-refusal")).toBe("context.unknown");
  await retired.body?.cancel();
});

test("a Page reads the activity record and named Host resources", async ({ onTestFinished }) => {
  const host = await bootSpaceHost({
    stateRoot: mkdtempSync(join(tmpdir(), "pe-page-activity-")),
    recordActivity: true,
    doc: target.key,
    fence: target.fence,
    sessions: false,
    reply: () => null,
  });
  const human = mintContext({ kind: "human", via: "local" });
  onTestFinished(async () => {
    retireContext(human);
    await host.close();
  });
  const toMs = Date.now();
  const args = { fromMs: toMs - 10000, toMs };
  const sample = tray(host.activity!, args.fromMs);
  const foreground = { ...app, processStartMs: args.fromMs - 1000 };
  sample(0, foreground);
  sample(5000, foreground);
  sample(10000, foreground, 5000);
  const slug = "activity-reader";
  const html = "<!doctype html><html><body>reader</body></html>";
  const action = randomUUID();
  const published = await host.http(
    "/actions",
    {
      id: action,
      key: "page.publish",
      target: { kind: "host" },
      input: { kind: "page", slug, title: slug, html },
    },
    human,
  );
  expect([200, 202], published.text).toContain(published.status);
  const call = (read: string, args: unknown) =>
    host.http("/pe/reads/value", { read, args }, human, undefined, { "x-pe-page": slug });
  const read = await call(shellActivity.key, args);
  expect(read.status, read.text).toBe(200);
  expect(shellActivity.data.parse(read.json.value)).toMatchObject({
    ...args,
    coverage: { trayCutoffMs: toMs - 5000, foregroundMs: 5000, unknownMs: 5000 },
  });
  expect(read.text).toContain(title);
  const receipt = await host.get(`/actions?id=${action}&wait=10000`, human);
  expect(JSON.parse(new TextDecoder().decode(receipt.bytes))).toMatchObject([
    { id: action, key: "page.publish", state: "succeeded" },
  ]);
  const acts = await call(shellActivity.key, {
    fromMs: toMs,
    toMs: Date.now() + 1,
    sources: ["action"],
  });
  expect(acts.status, acts.text).toBe(200);
  const { rows } = shellActivity.data.parse(acts.json.value);
  expect(new Set(rows.map((row) => row.source))).toEqual(new Set(["action"]));
  expect(rows.at(-1)).toMatchObject({
    id: action,
    key: "page.publish",
    label: null,
    state: "succeeded",
    run: null,
  });
  const pointers = await call("host.resource", { kind: "thread-pointers", thread: "t" });
  expect(pointers.status, pointers.text).toBe(200);
  expect(pointers.json.value).toMatchObject({ threadId: "t", pointers: [] });
  const scoped = await call("host.resource", { kind: "capabilities", doc: target.key });
  expect(scoped.status, scoped.text).toBe(200);
});

function tray(history: ActivityHistory, startMs = fromMs) {
  let sequence = 0;
  const session = randomUUID();
  return (
    ms: number,
    event:
      | (typeof app & { detail?: object; capture?: object[] })
      | {
          kind: "locked" | "idle" | "stop";
        } = app,
    lastInput = ms,
  ) =>
    history.line(
      JSON.stringify({
        source: "tray",
        session,
        sequence: ++sequence,
        at: startMs + ms,
        event:
          event.kind === "foreground" || event.kind === "idle"
            ? { ...event, lastInputMs: startMs + lastInput }
            : event,
      }),
    );
}

const open = Effect.fn("ActivityTest.open")(function* () {
  const rootPath = mkdtempSync(join(tmpdir(), "pe-dated-"));
  const config = {
    ...resolveDesktopHostConfig(["--no-revit"]),
    rootPath,
    stateTree: () => stateTree(rootPath),
  };
  const runtime: DesktopReadRuntime = {};
  const ctx = yield* Layer.build(desktopHostLayer(config, { readRuntime: runtime }));
  const db = sharedPeDb(desktopPeDbPath(config));
  const facts = new HostFacts(() => db, Date.now);
  yield* Effect.addFinalizer(() => Effect.promise(() => facts.close()));
  const authority = Context.get(ctx, AuthorityDb);
  const door = Context.get(ctx, ReadDoor);
  const read = (args: unknown = window, identity = owner) =>
    door
      .value({ read: shellActivity.key, args })
      .pipe(Effect.provideService(RequestIdentity, identity));
  const page = (args: unknown = window) =>
    read(args).pipe(Effect.map((answer) => shellActivity.data.parse(answer.value)));
  const connect = (history?: ActivityHistory, peaTurns?: PeaTurns) => {
    runtime.shellActivity = activityReader(authority, facts, history, undefined, peaTurns);
  };
  const recordPeaRead = Effect.gen(function* () {
    const receipts = createReceiptExport(authority, { host: null, web: null }, undefined, settle);
    yield* Effect.addFinalizer(() => Effect.promise(receipts.close));
    const run = { thread: "test-thread", turn: "test-run" };
    yield* receipts.recordEffect({ kind: "document-read", target, run });
    return run;
  });
  return { db, facts, ctx, read, page, connect, recordPeaRead, rootPath, authority };
});

effectTest(
  "the local owner reads one partition, exact openings, Pea instants and delayed syncs without Revit",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(fromMs + 33000);
      const { db, facts, ctx, page, connect, recordPeaRead, rootPath } = yield* open();
      const history = new ActivityHistory(db);
      const observe = new RevitObservations(facts, history);
      const sample = tray(history);
      sample(-5000);
      sample(5000);
      sample(11000, app, 10000);
      sample(12000, { kind: "stop" });
      sample(15000, { kind: "idle" });
      sample(20000, { kind: "idle" });
      sample(25000, { kind: "locked" });
      sample(30000, { kind: "locked" });
      sample(35000);
      sample(45000);
      const view = { kind: "view" as const, viewId: "9999999999999999999" };
      yield* Effect.promise(() =>
        observe.native({ source: "revit", at: fromMs + 48000, target, event: view }, processId),
      );
      yield* Effect.promise(() =>
        observe.native(
          { source: "revit", at: fromMs, target, event: { kind: "saved", saveAs: true } },
          processId,
        ),
      );
      yield* Effect.promise(() =>
        observe.native(
          { source: "revit", at: window.toMs, target, event: { kind: "closed" } },
          processId,
        ),
      );
      const lifetime = JSON.stringify([target.fence.incarnationId, target.fence.openId]);
      yield* Effect.promise(() =>
        facts.appendAll(
          [
            {
              kind: "document-lifecycle",
              action: "document-moved",
              document: local1,
              next: local2,
              lifetime,
            },
            {
              kind: "document-lifecycle",
              action: "document-opened",
              document: local1,
              next: local1,
              lifetime: JSON.stringify(["another", "opening"]),
            },
          ],
          fromMs + 13500,
        ),
      );
      const run = yield* recordPeaRead;
      const spoolRoot = join(rootPath, "spool");
      const sync = {
        at: new Date(fromMs + 22500).toISOString(),
        after: basis(5, local2),
        status: "cancelled",
      };
      const first = spool(spoolRoot, sync);
      yield* importSyncSpool(spoolRoot).pipe(Effect.provide(ctx));
      spool(spoolRoot, { ...sync, id: first });
      const second = spool(spoolRoot, { ...sync, status: "failed", capture: "abandoned" });
      yield* importSyncSpool(spoolRoot).pipe(Effect.provide(ctx));
      yield* TestClock.setTime(window.toMs);
      const persisted = db.db
        .select()
        .from(peDbSchema.activity)
        .all()
        .find((r) => r.source === SYNC_SOURCE && r.entryKey === first)!;
      const undated = randomUUID();
      db.transaction("activity-test.damage", (tx) =>
        tx
          .insert(peDbSchema.activity)
          .values([
            {
              source: SYNC_SOURCE,
              entryKey: randomUUID(),
              documentKey: persisted.documentKey,
              atMs: persisted.atMs,
              throughMs: persisted.throughMs,
              payloadJson: "{}",
            },
            {
              source: SYNC_SOURCE,
              entryKey: randomUUID(),
              documentKey: persisted.documentKey,
              atMs: persisted.atMs,
              throughMs: persisted.throughMs,
              payloadJson: persisted.payloadJson,
            },
            {
              source: SYNC_SOURCE,
              entryKey: undated,
              documentKey: persisted.documentKey,
              atMs: persisted.atMs,
              throughMs: persisted.throughMs,
              payloadJson: JSON.stringify({
                ...JSON.parse(persisted.payloadJson),
                id: undated,
                at: "2026",
              }),
            },
          ])
          .run(),
      );
      expect(
        db.db
          .select()
          .from(peDbSchema.activity)
          .all()
          .some((r) => r.payloadJson.includes(title)),
      ).toBe(true);
      connect(history);
      const { rows, coverage } = yield* page();
      expect(coverage).toMatchObject({
        skippedSyncs: 3,
        truncated: false,
        foregroundMs: 20000,
        excludedMs: 10000,
        unknownMs: 30000,
        conflictMs: 0,
      });
      expect(
        rows
          .filter((r) => r.source === "attention")
          .map((r) => [r.event.kind, r.at - fromMs, r.through - fromMs]),
      ).toEqual([
        ["foreground", 0, 10000],
        ["unknown", 10000, 15000],
        ["idle", 15000, 20000],
        ["unknown", 20000, 25000],
        ["locked", 25000, 30000],
        ["unknown", 30000, 35000],
        ["foreground", 35000, 45000],
        ["unknown", 45000, 60000],
      ]);
      expect(rows.filter((r) => r.source === "tray")).toMatchObject([
        { at: fromMs - 5000, end: "ended", clip: { fromMs, toMs: fromMs + 10000 } },
        {},
        {},
        { end: "unknown", through: fromMs + 45000 },
      ]);
      expect(rows.filter((r) => r.source === "document")).toMatchObject([
        {
          document: local1,
          next: local2,
          lifetime: [target.fence.incarnationId, target.fence.openId],
        },
        { document: local1, lifetime: ["another", "opening"] },
      ]);
      expect(rows.filter((r) => r.source === "save")).toMatchObject([
        { at: fromMs, fence: target.fence },
      ]);
      expect(rows.filter((r) => r.source === "document-read")).toMatchObject([
        { at: fromMs + 33000, run, target },
      ]);
      expect(rows.filter((r) => r.source === "revit")).toMatchObject([
        { ...processId, target, event: view },
      ]);
      const syncs = rows.filter((r) => r.source === "sync");
      expect(syncs.map((r) => r.id).sort()).toEqual([first, second].sort());
      expect(syncs.find((r) => r.id === second)).toMatchObject({
        at: fromMs + 22500,
        status: "failed",
        captureOutcome: "failed",
        after: sync.after,
      });
      expect((yield* page({ fromMs: fromMs + 45000, toMs: fromMs + 48000 })).rows).toMatchObject([
        { source: "attention", event: { kind: "unknown" } },
      ]);
      expect((yield* page({ fromMs: fromMs + 36000, toMs: fromMs + 40000 })).rows[0]).toMatchObject(
        {
          source: "tray",
          at: fromMs + 35000,
          through: fromMs + 40000,
          end: "unknown",
          clip: { fromMs: fromMs + 36000, toMs: fromMs + 40000 },
        },
      );
    }),
);

effectTest(
  "a call behind another window reads as one capture row, and the window in front carries its address",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(fromMs + 42000);
      const { db, connect, page } = yield* open();
      const history = new ActivityHistory(db);
      connect(history);
      const sample = tray(history);
      const call = [{ device: "microphone", app: "ms-teams" }];
      const browser = { ...app, app: "chrome", pid: 44, detail: { address: "example.test/sheet" } };
      sample(0);
      for (let ms = 5000; ms <= 30000; ms += 5000)
        sample(ms, { ...(ms < 20000 ? app : browser), capture: call }, 0);
      sample(35000, browser, 0);
      const unsettled = yield* page();
      expect(unsettled.rows.find((r) => r.source === "capture")).toMatchObject({ end: "unknown" });
      sample(40000, browser, 33000);
      const first = yield* page();
      expect(first.rows.filter((r) => r.source === "capture")).toMatchObject([
        {
          device: "microphone",
          app: "ms-teams",
          at: fromMs + 5000,
          through: fromMs + 30000,
          end: "ended",
        },
      ]);
      expect(
        first.rows.flatMap((r) =>
          r.source === "attention" && r.event.kind === "foreground"
            ? [[r.event.app, r.event.detail, r.at - fromMs, r.through - fromMs]]
            : [],
        ),
      ).toEqual([
        ["Revit", {}, 0, 15000],
        ["chrome", { address: "example.test/sheet" }, 20000, 33000],
      ]);
      expect(first.coverage).toMatchObject({ foregroundMs: 28000, excludedMs: 0 });
    }),
);

effectTest("a call still going is cut at the Tray cutoff so paging stays stable", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(fromMs + 12000);
    const { db, connect, page } = yield* open();
    const history = new ActivityHistory(db);
    connect(history);
    const sample = tray(history);
    const call = [{ device: "camera", app: "chrome" }];
    sample(0, { ...app, capture: call });
    sample(5000, { ...app, capture: call }, 0);
    for (let i = 0; i < 101; i++)
      history.observe({
        source: "revit",
        at: fromMs + 1000,
        target,
        event: { kind: "active" },
        ...processId,
      });
    sample(10000, { ...app, capture: call }, 0);
    const first = yield* page();
    expect(first.rows.find((r) => r.source === "capture")).toMatchObject({
      at: fromMs,
      through: fromMs + 10000,
      end: "unknown",
    });
    yield* TestClock.setTime(fromMs + 16000);
    sample(15000, { ...app, capture: call }, 0);
    const more = yield* page({ ...window, after: first.next });
    expect(more.version).toBe(first.version);
  }),
);

effectTest(
  "overlap, reused PID and exclusions cannot double count, and a single point survives",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(window.toMs);
      const { db, connect, page } = yield* open();
      const history = new ActivityHistory(db);
      connect(history);
      for (const [start, end, event] of [
        [0, 10000, app],
        [1000, 8000, app],
        [2000, 9000, { ...app, processStartMs: fromMs - 5000 }],
        [3000, 5000, { kind: "idle" }],
        [4000, 6000, { kind: "locked" }],
        [12000, 12000, app],
      ] as const) {
        const sample = tray(history);
        sample(start, event);
        sample(end, event);
      }
      const result = yield* page();
      expect(result.coverage).toMatchObject({
        foregroundMs: 3000,
        conflictMs: 4000,
        excludedMs: 3000,
        unknownMs: 50000,
      });
      expect(result.rows.at(-1)).toMatchObject({
        source: "tray",
        at: fromMs + 12000,
        through: fromMs + 12000,
      });
    }),
);

effectTest(
  "every caller the Host admits, its own Pea included, reads the record with window titles",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(fromMs + 20000);
      const { read, connect, ctx, db, authority, rootPath } = yield* open();
      const agent = {
        kind: "agent",
        thread: "same",
        turn: "same",
        ancestors: [],
        stopRequested: false,
      } as const;
      const pea = yield* identify({ ...agent, initiator: "owner" }, randomUUID(), "local").pipe(
        Effect.provide(ctx),
      );
      expect(pea.caller.kind).toBe("pea");
      const callers: RequestIdentityValue[] = [pea, owner];
      expect((yield* Effect.flip(read(window, owner))).status).toBe(503);
      const history = new ActivityHistory(db);
      const sample = tray(history);
      sample(0);
      sample(5000);
      sample(10000, { kind: "stop" });
      connect(history);
      for (const identity of callers) {
        const { value } = yield* read(window, identity);
        const rows = shellActivity.data.parse(value).rows;
        expect(rows.find((r) => r.source === "tray")).toMatchObject({
          event: { app: "Revit", title },
        });
      }
      const file = activityExportPath(rootPath);
      yield* writeActivityExport(authority, file);
      const exported = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(exported).toMatchObject([
        { source: "tray", at: fromMs, through: fromMs + 5000, event: { app: "Revit", title } },
      ]);
      for (const args of [
        { ...window, fromMs: window.toMs },
        { ...window, toMs: fromMs - 1 },
        { ...window, fromMs: 1.5 },
        { ...window, toMs: Number.MAX_SAFE_INTEGER + 1 },
        { ...window, asOfMs: fromMs },
        { ...window, document: local1 },
        { ...window, title },
      ])
        expect((yield* Effect.flip(read(args))).status).toBe(400);
    }),
);

effectTest(
  "a four-minute reading pause leaves the last minute unknown and its events visible",
  () =>
    Effect.gen(function* () {
      const now = fromMs + 245000;
      yield* TestClock.setTime(now);
      const { db, facts, ctx, page, connect, recordPeaRead, rootPath } = yield* open();
      const history = new ActivityHistory(db);
      connect(history);
      const sample = tray(history);
      sample(0);
      for (let ms = 5000; ms <= 245000; ms += 5000) sample(ms, app, 5000);
      const observe = new RevitObservations(facts, history);
      yield* Effect.promise(() =>
        observe.native(
          { source: "revit", at: now - 40000, target, event: { kind: "saved", saveAs: false } },
          processId,
        ),
      );
      const spoolRoot = join(rootPath, "spool");
      const id = spool(spoolRoot, { at: new Date(now - 30000).toISOString(), after: basis(2) });
      yield* importSyncSpool(spoolRoot).pipe(Effect.provide(ctx));
      const run = yield* recordPeaRead;
      history.observe({
        source: "revit",
        at: now - 10000,
        target,
        event: { kind: "active" },
        ...processId,
      });
      const lastMinute = { fromMs: now - 60000, toMs: now + 1000 };
      const recent = yield* page(lastMinute);
      expect(recent.asOfMs).toBe(now);
      expect(recent.rows).toMatchObject([
        { source: "attention", at: lastMinute.fromMs, through: now, event: { kind: "unknown" } },
        { source: "save", at: now - 40000 },
        { source: "sync", at: now - 30000, id },
        { source: "revit", at: now - 10000 },
        { source: "document-read", at: now, run },
      ]);
      expect(recent.coverage).toMatchObject({
        trayCutoffMs: fromMs + 5000,
        foregroundMs: 0,
        unknownMs: 60000,
        truncated: true,
      });
      const whole = yield* page({ fromMs, toMs: now });
      expect(whole.coverage).toMatchObject({
        foregroundMs: 5000,
        unknownMs: 240000,
        truncated: false,
      });
      expect(whole.rows.filter((r) => r.source !== "tray" && r.source !== "attention")).toEqual(
        recent.rows.slice(1, -1),
      );
    }),
);

effectTest("a refusal says how to go on, and following it answers the rest of the span", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(window.toMs);
    const { db, connect, page, read } = yield* open();
    const broken = yield* Effect.flip(read());
    expect(broken).toMatchObject({ status: 503, message: expect.stringContaining("op:logs.tail") });
    connect();
    const huge = { id: "huge", at: fromMs + 20000, through: fromMs + 30000 };
    const text = "\u8a2d".repeat(3700);
    db.transaction("activity-test.sources", (tx) => {
      for (let i = 0; i < 63; i++)
        storeObserved(tx, { from: `source-${"x".repeat(50)}-${i}`, rows: [] }, fromMs);
      const small = { kind: "note", title: "small", data: {}, through: null };
      storeObserved(
        tx,
        {
          from: "notes",
          rows: [
            { ...huge, kind: "note", title: "huge", data: { text } },
            { ...small, id: "before", at: fromMs + 10000, through: fromMs + 10000 },
            { ...small, id: "after", at: fromMs + 40000, through: fromMs + 40000 },
          ],
        },
        fromMs,
      );
    });
    const notes = { ...window, sources: ["observed"] };
    const first = yield* page(notes);
    expect(first.rows).toMatchObject([{ id: "before" }]);
    const refused = yield* Effect.flip(read({ ...notes, after: first.next }));
    expect(refused).toMatchObject({ status: 413 });
    const [, toMs, next] = /toMs (\d+),.*fromMs (\d+)\./.exec(refused.message)!;
    expect((yield* page({ ...notes, toMs: Number(toMs) })).rows).toMatchObject([{ id: "before" }]);
    expect((yield* page({ ...notes, fromMs: Number(next) })).rows).toMatchObject([{ id: "after" }]);
    expect((yield* page({ ...window, sources: ["attention"] })).coverage).toMatchObject({
      trayCutoffMs: window.toMs,
      unknownMs: 60000,
      totalRows: 1,
    });
    const other = yield* Effect.flip(read({ ...window, after: first.next }));
    expect(other).toMatchObject({ status: 409, message: expect.stringContaining("without after") });
  }),
);

effectTest("Desk reads the latest activity first without changing the chronological export", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(window.toMs);
    const { db, connect, page, read } = yield* open();
    const history = new ActivityHistory(db);
    connect(history);
    tray(history)(0);
    for (let i = 1; i <= 105; i++)
      history.observe({
        source: "revit",
        at: fromMs + i,
        target,
        event: { kind: "active" },
        ...processId,
      });
    const args = { ...window, newestFirst: true };
    const first = yield* page(args);
    expect(first.rows[0]?.at).toBe(fromMs + 105);
    expect(first.next).not.toBeNull();
    expect((yield* Effect.flip(read({ ...window, after: first.next }))).status).toBe(409);
    const readAll = Effect.fn(function* (query: typeof window) {
      const rows = [];
      let result = yield* page(query);
      while (result.next) {
        rows.push(...result.rows);
        result = yield* page({ ...query, after: result.next });
      }
      return [...rows, ...result.rows];
    });
    expect(yield* readAll(args)).toEqual((yield* readAll(window)).reverse());
  }),
);

const mail = { ...app, app: "Mail", pid: 19 };
for (const [transition, event, lastInput, quietWindow = app] of [
  ["switch", mail, 5000],
  ["idle onset", { kind: "idle" }, 5000],
  ["idle onset after a quiet switch", { kind: "idle" }, 5000, mail],
  ["lock", { kind: "locked" }, 5000],
  ["stop", { kind: "stop" }, 5000],
  ["resume", app, 29500],
  ["quiet tick", app, 5000],
] as const) {
  effectTest(`a later ${transition} preserves the cutoff version and its Revit points`, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(fromMs + 27500);
      const { db, connect, page } = yield* open();
      const history = new ActivityHistory(db);
      connect(history);
      const sample = tray(history);
      sample(0);
      sample(5000);
      const cutoff = fromMs + 5000;
      for (let i = 0; i < 101; i++)
        history.observe({
          source: "revit",
          at: cutoff,
          target,
          event: { kind: "active" },
          ...processId,
        });
      for (let ms = 10000; ms <= 25000; ms += 5000) sample(ms, quietWindow, 5000);
      const first = yield* page();
      expect(first.asOfMs).toBe(fromMs + 27500);
      expect(first.next).toMatchObject({ asOfMs: first.asOfMs, trayCutoffMs: cutoff });
      expect(first.coverage).toMatchObject({
        trayCutoffMs: cutoff,
        foregroundMs: 5000,
        unknownMs: 22500,
      });
      expect(first.rows[0]).toMatchObject({ source: "tray", through: cutoff, end: "unknown" });
      yield* TestClock.setTime(fromMs + 31000);
      sample(30000, event, lastInput);
      const fresh = yield* page();
      expect(fresh.rows[0]).toMatchObject({
        source: "tray",
        through: fromMs + lastInput,
        end: event.kind === "foreground" ? "unknown" : "ended",
      });
      expect(fresh.coverage.foregroundMs).toBe(lastInput);
      if (event.kind === "idle") expect(fresh.coverage.excludedMs).toBe(25000);
      const rows = [...first.rows];
      let next = first.next;
      while (next) {
        const more = yield* page({ ...window, after: next });
        expect(more.version).toBe(first.version);
        expect(more.coverage).toEqual(first.coverage);
        rows.push(...more.rows);
        next = more.next;
      }
      const points = rows.filter((r) => r.source === "revit");
      expect(points.every((r) => r.at === cutoff)).toBe(true);
      expect(new Set(points.map((r) => r.id)).size).toBe(101);
    }),
  );
}

effectTest(
  "only the selected recorder freezes Tray time, and an earlier end invalidates paging",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(fromMs + 7500);
      const { db, connect, page, read } = yield* open();
      const history = new ActivityHistory(db);
      connect(history);
      const current = tray(history);
      const earlier = tray(new ActivityHistory(db));
      earlier(0);
      earlier(1000);
      current(2000);
      current(5000);
      for (let i = 0; i < 101; i++)
        history.observe({
          source: "revit",
          at: fromMs + 7000,
          target,
          event: { kind: "active" },
          ...processId,
        });
      const first = yield* page();
      expect(first.next?.trayCutoffMs).toBe(fromMs + 5000);
      expect(first.rows[0]).toMatchObject({ through: fromMs + 1000, end: "unknown" });
      yield* TestClock.setTime(fromMs + 8000);
      earlier(8000, { kind: "stop" });
      expect((yield* page()).rows[0]).toMatchObject({ through: fromMs + 1000, end: "ended" });
      expect((yield* Effect.flip(read({ ...window, after: first.next }))).status).toBe(409);
    }),
);

effectTest(
  "a live cursor survives continuing samples but refuses changed evidence, a new window and eviction",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(fromMs + 7500);
      const { db, facts, connect, read, page } = yield* open();
      const history = new ActivityHistory(db, 602);
      connect(history);
      const sample = tray(history);
      sample(0);
      for (let i = 0; i < 600; i++)
        history.observe({
          source: "revit",
          at: fromMs,
          target,
          event: { kind: "active" },
          ...processId,
        });
      sample(5000);
      const first = yield* page();
      expect(first.asOfMs).toBe(fromMs + 7500);
      expect(first.next?.asOfMs).toBe(first.asOfMs);
      expect(first.coverage).toMatchObject({
        foregroundMs: 5000,
        unknownMs: 2500,
        truncated: true,
      });
      const ids = new Set<string>();
      let result = first;
      let t = 5000;
      while (true) {
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(18000);
        for (const row of result.rows) {
          expect(row.at).toBeLessThanOrEqual(first.asOfMs);
          if (row.source === "revit") ids.add(row.id);
          if (row.source === "tray" || row.source === "attention")
            expect(row.through).toBeLessThanOrEqual(first.asOfMs);
        }
        if (!result.next) break;
        t += 5000;
        yield* TestClock.setTime(fromMs + t);
        sample(t);
        if (t === 10000)
          yield* Effect.promise(() =>
            facts.appendAll(
              [{ kind: "document-saved", document: local1, fence: target.fence, saveAs: false }],
              fromMs + t,
            ),
          );
        result = yield* page({ ...window, after: result.next });
        expect(result.version).toBe(first.version);
        expect(result.coverage).toEqual(first.coverage);
      }
      expect(ids.size).toBe(600);
      const resume = { ...window, after: first.next };
      expect(
        (yield* Effect.flip(
          read({ ...window, after: { ...first.next, trayCutoffMs: fromMs + 5001 } }),
        )).status,
      ).toBe(409);
      expect(
        (yield* Effect.flip(
          read({ ...window, after: { ...first.next, trayCutoffMs: first.asOfMs + 1 } }),
        )).status,
      ).toBe(400);
      expect((yield* Effect.flip(read({ ...resume, toMs: window.toMs + 1 }))).status).toBe(409);
      expect(
        (yield* Effect.flip(
          read({ ...window, after: { ...first.next, asOfMs: first.asOfMs - 1 } }),
        )).status,
      ).toBe(409);
      const current = yield* page();
      expect(current.coverage.foregroundMs).toBe(t);
      sample(t + 1000, { kind: "stop" });
      expect((yield* page({ ...window, after: current.next })).version).toBe(current.version);
      expect((yield* page(resume)).version).toBe(first.version);
      yield* Effect.promise(() =>
        facts.appendAll(
          [{ kind: "document-saved", document: local2, fence: target.fence, saveAs: true }],
          first.asOfMs - 1,
        ),
      );
      expect((yield* Effect.flip(read(resume))).status).toBe(409);
      const beforeEviction = yield* page();
      sample(t + 2000, { kind: "locked" });
      sample(t + 3000);
      expect((yield* Effect.flip(read({ ...window, after: beforeEviction.next }))).status).toBe(
        409,
      );
      expect((yield* page()).coverage.activity).toBe("evicted");
    }),
);

effectTest("a day holding a Revit exit reads back with the launch id the SDK gave it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(fromMs + 33000);
    const { page, connect, authority } = yield* open();
    const receipts = createReceiptExport(authority, { host: null, web: null }, undefined, settle);
    yield* Effect.addFinalizer(() => Effect.promise(receipts.close));
    const launch = "l-00563777245b4f38a9e7cac42223c6b3";
    yield* Effect.promise(async () =>
      receipts.record(
        {
          kind: "usage",
          event: "revit_process_exit",
          counters: { revitVersion: "2026", revitProcessSessionId: launch, exitCode: 0 },
        },
        { requestId: randomUUID() },
        undefined,
        { id: randomUUID(), at: new Date(fromMs + 1000).toISOString() },
      ),
    );
    connect();
    yield* TestClock.setTime(window.toMs);
    const { rows } = yield* page({ ...window, sources: ["machine"] });
    expect(rows).toMatchObject([
      { source: "machine", event: "revit_process_exit", processSessionId: launch, exitCode: 0 },
    ]);
  }),
);

effectTest("the horizon hides later points, syncs and ends without inventing future gaps", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(fromMs - 1);
    const { db, ctx, rootPath, connect, page } = yield* open();
    const sample = tray(new ActivityHistory(db));
    sample(0);
    sample(10000);
    sample(11000, { kind: "stop" });
    const spoolRoot = join(rootPath, "spool");
    spool(spoolRoot, { at: new Date(fromMs + 6000).toISOString(), after: basis(1, local1) });
    yield* importSyncSpool(spoolRoot).pipe(Effect.provide(ctx));
    connect();
    expect(yield* page()).toMatchObject({
      rows: [],
      next: null,
      coverage: { totalRows: 0, unknownMs: 0, truncated: true },
    });
    yield* TestClock.setTime(fromMs + 5000);
    const clipped = yield* page();
    expect(clipped.rows).toMatchObject([
      { source: "tray", through: fromMs + 5000, end: "unknown" },
      { source: "attention", through: fromMs + 5000 },
    ]);
    yield* TestClock.setTime(window.toMs);
    expect((yield* page()).rows).toMatchObject([
      { source: "tray", through: fromMs + 10000, end: "ended" },
      { source: "attention", through: fromMs + 10000 },
      { source: "sync", at: fromMs + 6000 },
      { source: "attention", event: { kind: "unknown" } },
    ]);
  }),
);

const turn = {
  thread: "thread-1",
  title: "Size the riser",
  parent: null,
  model: "claude-fable-5-2",
  turn: "run-1",
  ordinal: 1,
  status: "completed",
  requestedAt: fromMs + 1000,
  completedAt: fromMs + 3000,
};

test("a turn still running at the horizon ends unknown there, and T3 answers outside the contract are unreadable", () => {
  const late = { ...turn, turn: "run-2", ordinal: 2, completedAt: fromMs + 9000 };
  expect(peaRows([turn, late, { ...late, completedAt: null }], fromMs + 5000)).toEqual({
    state: "read",
    rows: [
      {
        source: "pea",
        at: fromMs + 1000,
        through: fromMs + 3000,
        end: "ended",
        run: { thread: "thread-1", turn: "run-1" },
        ordinal: 1,
        title: "Size the riser",
        status: "completed",
        model: "claude-fable-5-2",
        parent: null,
      },
      expect.objectContaining({ through: fromMs + 5000, end: "unknown" }),
      expect.objectContaining({ through: fromMs + 5000, end: "unknown" }),
    ],
  });
  expect(peaRows([{ ...turn, status: "dreaming" }], fromMs)).toEqual({
    rows: [],
    state: "unreadable",
  });
});

effectTest(
  "Pea turns read beside the other rows, and a turn finishing or a chat renamed mid-paging keeps the cursor",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(fromMs + 7500);
      const { db, connect, page } = yield* open();
      const history = new ActivityHistory(db);
      const running = { ...turn, turn: "run-2", ordinal: 2, status: "running" };
      let turns: unknown = [turn, { ...running, requestedAt: fromMs + 4000, completedAt: null }];
      const spans: unknown[] = [];
      connect(history, async (span) => {
        spans.push(span);
        if (turns === null) throw Error("T3 is closing");
        return turns;
      });
      tray(history)(0);
      for (let i = 0; i < 101; i++)
        history.observe({
          source: "revit",
          at: fromMs + 7000,
          target,
          event: { kind: "active" },
          ...processId,
        });
      const first = yield* page();
      expect(spans).toEqual([{ fromMs, toMs: fromMs + 7501 }]);
      expect(first.coverage.pea).toBe("read");
      const peaOf = (rows: typeof first.rows) => rows.filter((row) => row.source === "pea");
      expect(peaOf(first.rows)).toMatchObject([
        { source: "pea", title: "Size the riser", through: fromMs + 3000, end: "ended" },
        { source: "pea", at: fromMs + 4000, through: fromMs + 7500, end: "unknown" },
      ]);
      yield* TestClock.setTime(fromMs + 8000);
      turns = [
        { ...turn, title: "Riser sizing" },
        {
          ...running,
          title: "Riser sizing",
          status: "completed",
          requestedAt: fromMs + 4000,
          completedAt: fromMs + 7800,
        },
      ];
      const rest = yield* page({ ...window, after: first.next });
      expect(rest.next).toBeNull();
      expect(first.rows.length + rest.rows.length).toBe(first.coverage.totalRows);
      expect(peaOf((yield* page()).rows)[1]).toMatchObject({
        title: "Riser sizing",
        through: fromMs + 7800,
        end: "ended",
        status: "completed",
      });
      turns = null;
      const closing = yield* page();
      expect(closing.coverage.pea).toBe("unreadable");
      expect(closing.coverage.totalRows).toBe(first.coverage.totalRows - 2);
      connect(history);
      expect((yield* page()).coverage.pea).toBe("absent");
    }),
);

test("a sync spooled while the Host runs appears in shell.activity once its capture arrives, with no roster event", async ({
  onTestFinished,
}) => {
  const host = await bootSpaceHost({
    stateRoot: mkdtempSync(join(tmpdir(), "pe-sync-activity-")),
    recordActivity: true,
    doc: target.key,
    fence: target.fence,
    sessions: false,
    reply: () => null,
  });
  const human = mintContext({ kind: "human", via: "local" });
  onTestFinished(async () => {
    retireContext(human);
    await host.close();
  });
  const syncAt = Date.now() - 1000;
  const readSyncs = async () => {
    const res = await host.http(
      "/pe/reads/value",
      { read: shellActivity.key, args: { fromMs: syncAt - 5000, toMs: Date.now() + 5000 } },
      human,
    );
    expect(res.status).toBe(200);
    return shellActivity.data
      .parse(JSON.parse(res.text).value)
      .rows.filter((row) => row.source === "sync");
  };
  const spoolRoot = join(host.stateDir, "cache", "sync-spool");
  expect(existsSync(spoolRoot)).toBe(false);
  expect(await readSyncs()).toEqual([]);

  const id = spool(spoolRoot, {
    at: new Date(syncAt).toISOString(),
    after: basis(4),
    capture: null,
  });
  expect(await readSyncs()).toEqual([]);
  expect(existsSync(join(spoolRoot, "rejected"))).toBe(false);
  expect(readdirSync(spoolRoot)).toEqual([`${id}.sync.json`]);

  landCapture(spoolRoot, id, digestOf([wall(0)], 7));
  expect(await readSyncs()).toMatchObject([
    { source: "sync", id, document: local1, captureOutcome: "captured" },
  ]);
  expect(await readSyncs()).toHaveLength(1);
  expect(readdirSync(spoolRoot)).toEqual([]);
});
