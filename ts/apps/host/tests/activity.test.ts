import { NodeHttpServer } from "@effect/platform-node";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { AuthorityDb, hostCoreLayer, RequestIdentity, RevitFleet } from "@pe/host-core";
import { openPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { Context, Effect, FiberSet, Layer, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { gunzipSync } from "node:zlib";
import { PostHog } from "posthog-node";
import { expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { ActivityHistory, readActivity } from "../src/activity.ts";
import { HostFacts } from "../src/host-facts.ts";
import { observeRevitExits } from "../src/installed-tray.ts";
import { nativeReceiptsRoute } from "../src/native-receipts-route.ts";
import { createReceiptExport, ReceiptExport } from "../src/receipt-export.ts";
import { RevitObservations } from "../src/revit-observations.ts";
import { effectTest } from "./effect-test.ts";

const privateTitle = "Private planning\r\nrevit 321 1234567890123 99 — 日";
const start = 1_800_000_000_000;
const session = randomUUID();
const foreground = {
  kind: "foreground",
  app: "Revit",
  pid: 321,
  processStartMs: 1234567890123,
  title: privateTitle,
};
let sequence = 0;
const line = (ms: number, event: Record<string, unknown> = foreground, lastInput = ms) =>
  JSON.stringify({
    source: "tray",
    session,
    sequence: ++sequence,
    at: start + ms,
    event:
      event.kind === "foreground" || event.kind === "idle"
        ? { ...event, lastInputMs: start + lastInput }
        : event,
  });
const dbPath = () => join(mkdtempSync(join(tmpdir(), "pe-attention-")), "pe.db");

test("quiet samples hold the cutoff at the last input across window changes", () => {
  const db = openPeDb(dbPath());
  try {
    const history = new ActivityHistory(db);
    const rows = () => readActivity(db.db, start, Infinity);
    const horizon = (ms: number) => history.trayCutoff(start + ms) - start;
    history.line(line(0));
    for (let ms = 5000; ms <= 25000; ms += 5000) history.line(line(ms, foreground, 4250));
    expect(horizon(27000)).toBe(4250);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ at: start, through: start + 4250, end: "unknown" });
    history.line(line(30000, foreground, 29500));
    expect(horizon(31000)).toBe(29500);
    for (let ms = 35000; ms <= 50000; ms += 5000) history.line(line(ms, foreground, 29500));
    expect(horizon(52000)).toBe(29500);
    history.line(line(55000, { ...foreground, title: "Another window" }, 29500));
    expect(horizon(56000)).toBe(29500);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ at: start, through: start + 29500, end: "ended" });
    history.line(line(60000, { kind: "locked" }));
    expect(horizon(61000)).toBe(60000);
    expect(rows()[1]).toMatchObject({ at: start + 60000, event: { kind: "locked" } });
  } finally {
    db.close();
  }
});

test("stalls, disconnects and a Host restart release the horizon without bridging missing samples", () => {
  const path = dbPath();
  const db = openPeDb(path);
  try {
    const history = new ActivityHistory(db);
    const horizon = (ms: number) => history.trayCutoff(start + ms) - start;
    history.line(line(0));
    history.line(line(5000, foreground, 4250));
    expect(horizon(17000)).toBe(4250);
    expect(horizon(17001)).toBe(17001);
    history.line(line(18000));
    expect(horizon(19000)).toBe(18000);
    history.disconnect();
    expect(horizon(19000)).toBe(19000);
    history.line(line(20000));
    expect(horizon(21000)).toBe(20000);
  } finally {
    db.close();
  }
  const reopened = openPeDb(path);
  try {
    const rows = readActivity(reopened.db, start, Infinity);
    expect(new ActivityHistory(reopened).trayCutoff(start + 21000)).toBe(start + 21000);
    expect(
      rows.map((row) => row.source === "tray" && [row.at - start, row.through - start]),
    ).toEqual([
      [0, 4250],
      [18000, 18000],
      [20000, 20000],
    ]);
  } finally {
    reopened.close();
  }
});

test("the entire idle interval is excluded across foreground switches, including the unsettled tail", () => {
  const db = openPeDb(dbPath());
  try {
    const history = new ActivityHistory(db);
    const lastInput = 4250;
    history.line(line(0));
    for (let ms = 5000; ms <= 300000; ms += 5000) {
      const event =
        ms >= 120000 && ms < 220000 ? { ...foreground, app: "Outlook", pid: 654 } : foreground;
      history.line(line(ms, event, lastInput));
    }
    const spans = () =>
      readActivity(db.db, 0, Infinity).map(
        (row) => row.source === "tray" && [row.event.kind, row.at - start, row.through - start],
      );
    expect(spans()).toEqual([["foreground", 0, lastInput]]);
    history.line(line(305000, { kind: "idle" }, lastInput));
    history.line(line(310000, { kind: "idle" }, lastInput));
    history.line(line(315000));
    expect(spans()).toEqual([
      ["foreground", 0, lastInput],
      ["idle", lastInput, 310000],
      ["foreground", 315000, 315000],
    ]);
  } finally {
    db.close();
  }
});

test("idle backdating stops at the last break in observation, even across database reopen", () => {
  const path = dbPath();
  const first = openPeDb(path);
  try {
    const history = new ActivityHistory(first);
    history.line(line(0));
    history.line(line(5000, foreground, 3500));
    history.line(line(280000, foreground, 3500));
    history.line(line(285000, foreground, 3500));
    sequence++;
    history.line(line(290000, foreground, 3500));
    history.line(line(295000, foreground, 3500));
    history.line(line(300000, foreground, 3500));
    history.line(line(305000, { kind: "idle" }, 3500));
    history.line(line(310000, { kind: "locked" }));
    history.line(line(315000, { kind: "idle" }, 3500));
    history.line(line(320000, { kind: "stop" }));
    history.line(line(325000, { kind: "idle" }, 3500));
  } finally {
    first.close();
  }
  const db = openPeDb(path);
  try {
    const history = new ActivityHistory(db);
    history.line(line(330000, { kind: "idle" }, 3500));
    history.line(line(335000, foreground, 332000));
    history.line(line(340000, foreground, 338000));
    history.line(line(345000, foreground, 338000));
    history.line(line(350000, { kind: "stop" }));
    const rows = readActivity(db.db, 0, Infinity);
    expect(
      rows.map(
        (row) => row.source === "tray" && [row.event.kind, row.at - start, row.through - start],
      ),
    ).toEqual([
      ["foreground", 0, 3500],
      ["idle", 290000, 305000],
      ["locked", 310000, 310000],
      ["idle", 315000, 315000],
      ["idle", 325000, 325000],
      ["idle", 330000, 330000],
      ["foreground", 335000, 338000],
    ]);
  } finally {
    db.close();
  }
});

test("only consecutive observations extend attention, even across a database reopen", () => {
  const path = dbPath();
  const first = openPeDb(path);
  try {
    const history = new ActivityHistory(first);
    history.line(line(0));
    history.line(line(5000));
    history.line(line(10000, { kind: "idle" }));
    history.line(line(15000, { kind: "locked" }));
    history.line(line(20000));
    history.line(line(21000, { kind: "stop" }));
    history.line(line(31000));
    history.line(line(60000));
    history.line(line(61000, { kind: "gap" }));
    history.line(line(62000));
    history.line(line(63000, { kind: "locked", title: privateTitle }));
    history.line(line(64000));
    history.line("{" + privateTitle);
    history.line(line(65000));
  } finally {
    first.close();
  }
  const db = openPeDb(path);
  try {
    const history = new ActivityHistory(db);
    history.line(line(66000));
    sequence++;
    history.line(line(67000));
    const rows = readActivity(db.db, start, start + 100000);
    expect(
      rows.map(
        (row) =>
          row.source === "tray" && [row.event.kind, row.at - start, row.through - start, row.end],
      ),
    ).toEqual([
      ["foreground", 0, 5000, "ended"],
      ["idle", 10000, 10000, "ended"],
      ["locked", 15000, 15000, "ended"],
      ["foreground", 20000, 20000, "ended"],
      ["foreground", 31000, 31000, "unknown"],
      ["foreground", 60000, 60000, "unknown"],
      ["foreground", 62000, 62000, "unknown"],
      ["foreground", 64000, 64000, "unknown"],
      ["foreground", 65000, 65000, "unknown"],
      ["foreground", 66000, 66000, "unknown"],
      ["foreground", 67000, 67000, "unknown"],
    ]);
    expect(readActivity(db.db, start + 4000, start + 10000)).toEqual([rows[0]]);
    const titles = rows.flatMap((r) =>
      r.source === "tray" && r.event.kind === "foreground" ? [r.event.title] : [],
    );
    expect(titles.length).toBeGreaterThan(0);
    expect(new Set(titles)).toEqual(new Set([privateTitle]));
    expect(db.db.select().from(peDbSchema.hostFact).all()).toHaveLength(0);
  } finally {
    db.close();
  }
});

test("a settled detail value splits a span, an unchanged one does not, and a malformed one drops the line", () => {
  const db = openPeDb(dbPath());
  try {
    const history = new ActivityHistory(db);
    const browser = (address: string) => ({ ...foreground, app: "chrome", detail: { address } });
    history.line(line(0, browser("example.test/a")));
    history.line(line(5000, browser("example.test/a")));
    history.line(line(10000, browser("example.test/b")));
    history.line(line(15000, { ...foreground, app: "chrome", detail: { Address: "x" } }));
    history.line(line(20000, { ...foreground, app: "chrome" }));
    expect(
      readActivity(db.db, 0, Infinity).map(
        (row) =>
          row.source === "tray" &&
          row.event.kind === "foreground" && [
            row.at - start,
            row.through - start,
            row.event.detail,
          ],
      ),
    ).toEqual([
      [0, 5000, { address: "example.test/a" }],
      [10000, 10000, { address: "example.test/b" }],
      [20000, 20000, {}],
    ]);
  } finally {
    db.close();
  }
});

test("a held device is one span across window changes and locks, counts as presence, and never bridges a break", () => {
  const db = openPeDb(dbPath());
  try {
    const history = new ActivityHistory(db);
    const microphone = { device: "microphone", app: "Zoom" };
    const other = { ...foreground, title: "Another window" };
    history.line(line(0));
    for (let ms = 5000; ms <= 25000; ms += 5000)
      history.line(line(ms, { ...(ms < 15000 ? foreground : other), capture: [microphone] }, 0));
    expect(history.trayCutoff(start + 26000)).toBe(start + 25000);
    history.line(line(30000, other, 0));
    history.line(
      line(35000, { kind: "locked", capture: [microphone, { device: "camera", app: "Zoom" }] }),
    );
    history.line(line(40000, { kind: "gap" }));
    history.line(line(45000, { ...other, capture: [microphone] }, 0));
    history.line(line(50000, { ...other, capture: [{ device: "speaker", app: "Zoom" }] }, 0));
    const rows = readActivity(db.db, 0, Infinity);
    expect(
      rows.flatMap((row) =>
        row.source === "capture"
          ? [[row.device, row.app, row.at - start, row.through - start, row.end]]
          : [],
      ),
    ).toEqual([
      ["microphone", "Zoom", 5000, 25000, "ended"],
      ["microphone", "Zoom", 35000, 35000, "unknown"],
      ["camera", "Zoom", 35000, 35000, "unknown"],
      ["microphone", "Zoom", 45000, 45000, "unknown"],
    ]);
    expect(
      rows.flatMap((row) =>
        row.source === "tray" ? [[row.event.kind, row.at - start, row.through - start]] : [],
      ),
    ).toEqual([
      ["foreground", 0, 10000],
      ["foreground", 15000, 25000],
      ["locked", 35000, 35000],
      ["foreground", 45000, 45000],
    ]);
  } finally {
    db.close();
  }
});

test("the private limit evicts oldest observations in the writing transaction", () => {
  const db = openPeDb(dbPath());
  try {
    const history = new ActivityHistory(db, 3);
    for (let i = 0; i < 20; i++) {
      history.line(line(i, { ...foreground, title: String(i) }));
      expect(readActivity(db.db, 0, Infinity)).toHaveLength(Math.min(i + 1, 3));
    }
    expect(readActivity(db.db, 0, Infinity).map((r) => r.at - start)).toEqual([17, 18, 19]);
  } finally {
    db.close();
  }
});

effectTest(
  "one Tray pipe isolates titles from PostHog, and the admitted native process records real instants only",
  () =>
    Effect.gen(function* () {
      const ports = createInMemoryTestLayer({ lane: "installed", serviceName: "host" });
      const ctx = yield* Layer.build(hostCoreLayer().pipe(Layer.provideMerge(ports.layer)));
      const fleet = Context.get(ctx, RevitFleet);
      const run = yield* FiberSet.makeRuntimePromise();
      const db = openPeDb(dbPath());
      const facts = new HostFacts(() => db, Date.now);
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await facts.close();
          db.close();
        }),
      );
      const activity = new ActivityHistory(db);
      const observations = new RevitObservations(facts, activity);
      const received: Array<{ event: string }> = [];
      const receiver = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const data = JSON.parse((bytes[0] === 31 ? gunzipSync(bytes) : bytes).toString());
        received.push(...(data.batch ?? [data]));
        res.end("{}");
      });
      const listen = (server: ReturnType<typeof createServer>) =>
        Effect.gen(function* () {
          yield* Effect.promise(
            () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
          );
          yield* Effect.addFinalizer(() =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  server.closeAllConnections();
                  server.close(() => resolve());
                }),
            ),
          );
          const address = server.address();
          if (!address || typeof address === "string") throw Error("Receiver did not start");
          return "http://127.0.0.1:" + address.port;
        });
      const build = "a".repeat(12);
      const telemetry = createReceiptExport(
        Context.get(ctx, AuthorityDb),
        {
          host: {
            version: "0.7.43",
            build,
            commit: "a".repeat(40),
            component: "host",
            lane: "installed",
            installId: randomUUID(),
            processSessionId: randomUUID(),
          },
          web: null,
        },
        new PostHog("local-test", {
          host: yield* listen(receiver),
          flushAt: 1,
          fetchRetryCount: 0,
        }),
        run,
      );
      const commands = new PassThrough();
      const replies = new PassThrough();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          replies.end();
          commands.end();
          await telemetry.close();
        }),
      );
      observeRevitExits(commands, replies, "host", { fleet, telemetry, run, activity });
      const processId = foreground.pid;
      const processStartUtcUnixMs = foreground.processStartMs;
      const sessionId = "l-activity-primary";
      const docIncarnationId = randomUUID();
      const secondDocIncarnationId = randomUUID();
      const secondSession = "l-activity-secondary";
      const second = {
        pid: processId + 1,
        instance: secondDocIncarnationId,
        launchId: secondSession,
      };
      yield* ports.controls.revit.setDocs(sessionId, [
        {
          key: {
            id: "doc:sample",
            kind: "project",
            title: "Sample",
            isDetached: false,
            isWorkshared: false,
            isCentral: false,
          },
          fence: {
            documentKeyId: "doc:sample",
            openIncarnationId: docIncarnationId,
            openSequence: 1,
            revisionSequence: 1,
          },
          isActive: true,
          openedAtUtc: new Date(start).toISOString(),
        },
      ]);
      yield* ports.controls.revit.setDocs(secondSession, [
        {
          key: {
            id: "doc:sample",
            kind: "project",
            title: "Sample",
            isDetached: false,
            isWorkshared: false,
            isCentral: false,
          },
          fence: {
            documentKeyId: "doc:sample",
            openIncarnationId: secondDocIncarnationId,
            openSequence: 1,
            revisionSequence: 1,
          },
          isActive: true,
          openedAtUtc: new Date(start).toISOString(),
        },
      ]);
      for (const [id, pid, instance] of [
        [sessionId, processId, `PeTools-${randomUUID()}`],
        [secondSession, second.pid, `PeTools-${randomUUID()}`],
      ] as const)
        yield* ports.controls.revit.addSession({
          sessionId: id,
          sdkSessionId: id,
          year: 2025,
          buildStamp: build,
          process: {
            id: pid,
            startUtcUnixMs: processStartUtcUnixMs,
            instanceId: instance,
          },
          selector: {
            lane: "installed",
            serviceName: "host",
            installedRoot: null,
            sourceRoot: null,
          },
        });
      yield* fleet.events.pipe(
        Stream.filter(
          (e) =>
            e.type === "roster" &&
            e.roster.sessions.length === 2 &&
            e.roster.documents.some((d) => d.act.fence.incarnationId === docIncarnationId),
        ),
        Stream.runHead,
      );
      const serve = (anonymous: boolean) =>
        Effect.gen(function* () {
          const layer = Layer.mergeAll(
            Layer.succeedContext(ctx),
            NodeHttpServer.layerHttpServices,
            Layer.succeed(ReceiptExport, telemetry),
            Layer.succeed(RequestIdentity, {
              requestId: randomUUID(),
              caller: anonymous ? { kind: "anonymous" } : { kind: "human", via: "local" },
              readOnly: anonymous,
            }),
          );
          const http = yield* HttpRouter.toHttpEffect(
            nativeReceiptsRoute(observations).pipe(Layer.provide(layer)),
          );
          const handler = yield* NodeHttpServer.makeHandler(http, {
            scope: yield* Effect.scope,
          }).pipe(Effect.provide(layer));
          return yield* listen(createServer(handler));
        });
      const host = yield* serve(false);
      const anonymous = yield* serve(true);
      const send = async (
        ms: number,
        event: object,
        { pid = processId, instance = docIncarnationId, launchId = sessionId, url = host } = {},
      ) => {
        const target = {
          key: "doc:sample",
          fence: { incarnationId: instance, openId: "1", keyEpoch: 0 },
        };
        const answer = await fetch(url + "/api/revit/observations", {
          method: "POST",
          headers: { [HOST_RUNTIME_SERVICE_HEADER]: "host", "content-type": "application/json" },
          body: JSON.stringify({
            launchId,
            processId: pid,
            processStartUtcUnixMs,
            buildStamp: build,
            observation: { source: "revit", at: start + ms, target, event },
          }),
        });
        return answer.status;
      };
      yield* Effect.promise(async () => {
        await expect.poll(() => commands.readableLength).toBeGreaterThan(0);
        replies.write("activity " + line(0) + "\n");
        replies.write("activity " + line(5000) + "\n");
        expect(await send(5010, { kind: "active" })).toBe(204);
        expect(await send(5020, { kind: "view", viewId: "42" })).toBe(204);
        expect(await send(5030, { kind: "saved", saveAs: true })).toBe(204);
        expect(await send(5035, { kind: "saved", saveAs: false }, { url: anonymous })).toBe(403);
        expect(await send(5040, { kind: "closed" }, { instance: randomUUID() })).toBe(409);
        expect(await send(5050, { kind: "closed", title: privateTitle })).toBe(400);
        expect(await send(5060, { kind: "closed" })).toBe(204);
        replies.write("activity " + line(5100, { kind: "stop" }) + "\n");
        expect(await send(5200, { kind: "view", viewId: "43" })).toBe(204);
        replies.write("activity " + line(5300, { kind: "locked" }) + "\n");
        expect(await send(5400, { kind: "active" })).toBe(204);
        replies.write("activity " + line(5500, { kind: "idle" }) + "\n");
        expect(await send(5600, { kind: "view", viewId: "44" })).toBe(204);
        replies.write("activity " + line(5700, { ...foreground, title: "" }) + "\n");
        expect(await send(5250, { kind: "view", viewId: "45" })).toBe(204);
        const switchTo = (
          ms: number,
          pid: number,
          processStartMs = processStartUtcUnixMs,
          app = "Revit",
        ) =>
          replies.write(
            "activity " + line(ms, { ...foreground, app, pid, processStartMs, title: "" }) + "\n",
          );
        switchTo(5800, 654, processStartUtcUnixMs, "Outlook");
        expect(await send(5810, { kind: "active" })).toBe(204);
        expect(await send(5820, { kind: "saved", saveAs: false })).toBe(204);
        switchTo(5900, processId, processStartUtcUnixMs + 1);
        expect(await send(5910, { kind: "view", viewId: "46" })).toBe(204);
        switchTo(6000, second.pid);
        expect(await send(6010, { kind: "active" })).toBe(204);
        expect(await send(6020, { kind: "view", viewId: "47" }, second)).toBe(204);
        switchTo(6100, processId);
        expect(await send(6110, { kind: "active" }, second)).toBe(204);
        expect(await send(6120, { kind: "active" })).toBe(204);
        expect(
          readActivity(db.db, start + 5800, Infinity)
            .filter((r) => r.source === "revit")
            .map((r) => [r.pid, r.at - start]),
        ).toEqual([
          [second.pid, 6020],
          [processId, 6120],
        ]);
        replies.write("revit 321 1234567890123 0\n");
        await expect.poll(() => received.length).toBe(1);
        expect(received[0].event).toBe("revit_process_exit");
        expect(JSON.stringify(received)).not.toContain("Private planning");
        const rows = readActivity(db.db, 0, start + 5800).filter((row) => row.source !== "capture");
        expect(rows.map((row) => row.event.kind)).toEqual([
          "foreground",
          "active",
          "view",
          "locked",
          "idle",
          "foreground",
        ]);
        expect(rows.find((row) => row.event.kind === "foreground")).toMatchObject({
          event: { title: privateTitle },
        });
        expect(rows.filter((row) => row.source === "revit")).toMatchObject([
          {
            pid: processId,
            processStartMs: processStartUtcUnixMs,
            target: { fence: { incarnationId: docIncarnationId } },
          },
          { pid: processId, processStartMs: processStartUtcUnixMs, event: { viewId: "42" } },
        ]);
        const privateRows = db.db
          .select()
          .from(peDbSchema.activity)
          .all()
          .filter((r) => r.payloadJson.includes("Private planning"));
        expect(privateRows).toHaveLength(1);
        expect(JSON.parse(privateRows[0].payloadJson).event.title).toBe(privateTitle);
        expect(
          db.db
            .select()
            .from(peDbSchema.kv)
            .all()
            .some((r) => r.value.includes("Private planning")),
        ).toBe(false);
        const events = facts.read(0).entries;
        expect(events.map((e) => Date.parse(e.at) - start)).toEqual([5030, 5060, 5820]);
        expect(events.map((e) => e.event)).toMatchObject([
          { kind: "document-saved", saveAs: true },
          {
            kind: "document-lifecycle",
            action: "document-closed",
            lifetime: JSON.stringify([docIncarnationId, "1"]),
          },
          { kind: "document-saved", saveAs: false },
        ]);
        expect(JSON.stringify(events)).not.toContain("Private planning");
      });
    }),
);
