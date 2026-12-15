/**
 * SCT-70: `/pe/bridge` sends only the fields the fleet's declared event surface names
 * (`FleetEvent`, `FleetRoster`, `FleetDocument`, `RevitSessionRef` in `@pe/host-core`).
 * A real host over a real HTTP server and a real subscribed WebSocket client, real SQLite and the
 * real fleet intake; Revit is replaced only at the transport port. The transport's session ref
 * carries one field nothing declares, standing in for any field the fleet or transport keeps for
 * its own use (SCT-65's `discoveryIncomplete` is one), so the wire must drop it by construction.
 */
import { NodeHttpServer, NodeWS } from "@effect/platform-node";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { RevitFleet, RevitTransport, type RevitRoster, type RevitSessionRef } from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import WebSocket from "ws";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import { settle } from "./effect-test.ts";

const KEY = documentKeySchema.parse("sct70-model");
const fence = { incarnationId: "inc-a", openId: "open-a", keyEpoch: 1 };
const ref = {
  sessionId: "revit-a",
  process: { id: 7001, startUtcUnixMs: 1_700_000_000_000, instanceId: "a" },
  year: 2026,
  sdkSessionId: "sdk-a",
  buildStamp: "sct70",
  selector: { lane: "dev", serviceName: "sct70-a", sourceRoot: null, installedRoot: null },
  discoveryIncomplete: true,
} as RevitSessionRef;
const frame = (event: string, seq: number, changeRevision: number) =>
  JSON.stringify({
    event,
    incarnationId: fence.incarnationId,
    seq,
    documents: [
      {
        openId: fence.openId,
        key: KEY,
        fence,
        title: "Model.rvt",
        path: "C:/models/a/Model.rvt",
        isActive: true,
        isFamilyDocument: false,
        changeRevision,
        projectHome: null,
      },
    ],
  });

// The declared surface, as field names. Any key outside these sets is undeclared on the wire.
const SESSION = ["sessionId", "process", "year", "sdkSessionId", "buildStamp", "selector"];
const PROCESS = ["id", "startUtcUnixMs", "instanceId"];
const SELECTOR = ["lane", "serviceName", "sourceRoot", "installedRoot"];
const DOCUMENT = [
  ...["sessionId", "act", "title", "isActive", "changeRevision", "isFamilyDocument", "address"],
  ...["projectHome", "path", "centralPath", "persistence", "window", "isModified"],
];
const ROSTER = ["sessions", "documents", "lineage", "complete"];
const extra = (at: string, value: object, declared: string[]) =>
  Object.keys(value)
    .filter((key) => !declared.includes(key))
    .map((key) => `${at}.${key}`);
const undeclaredSession = (at: string, s: Record<string, object>) => [
  ...extra(at, s, SESSION),
  ...extra(`${at}.process`, s.process!, PROCESS),
  ...extra(`${at}.selector`, s.selector!, SELECTOR),
];
type Frame = { type: string; sessions?: never[]; event?: Record<string, never> };
const undeclared = (message: Frame): string[] => {
  if (message.type === "bridge.snapshot")
    return message.sessions!.flatMap((s, i) => undeclaredSession(`sessions[${i}]`, s));
  const event = message.event!;
  const at = `event(${String(event.type)})`;
  switch (event.type as string) {
    case "roster": {
      const roster = event.roster as Record<string, never[]>;
      return [
        ...extra(`${at}.roster`, roster, ROSTER),
        ...roster.sessions!.flatMap((s, i) => undeclaredSession(`${at}.sessions[${i}]`, s)),
        ...roster.documents!.flatMap((d, i) => extra(`${at}.documents[${i}]`, d, DOCUMENT)),
      ];
    }
    case "document-changed":
      return [
        ...extra(at, event, ["type", "document"]),
        ...extra(`${at}.document`, event.document, DOCUMENT),
      ];
    case "session-ended":
      return extra(at, event, ["type", "sessionId"]);
    default:
      return [`${at}: undeclared kind`];
  }
};

async function boot() {
  const root = mkdtempSync(join(tmpdir(), "pe-sct70-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const rosters = await settle(Queue.unbounded<RevitRoster>());
  const feed = await settle(Queue.unbounded<string>());
  // The fleet opens on the transport's first roster: no Revit yet.
  await settle(Queue.offer(rosters, { sessions: [], complete: true }));
  const transport = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.fromQueue(rosters),
      events: () => Stream.fromQueue(feed),
      exchange: () => Effect.die("SCT-70 sends no ops"),
    }),
  );
  const config = {
    ...resolveDesktopHostConfig(),
    rootPath: stateDir,
    stateTree: () => stateTree(stateDir),
  };
  const dbPath = desktopPeDbPath(config);
  const scope = Scope.makeUnsafe();
  const server = createServer();
  let port = 0;
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  // One runtime: the app's routes fill it, the core's reads answer from it.
  const readRuntime = {};
  const coreLayer = desktopHostLayer(config, {
    readRuntime,
    ports: {
      authorityDb: { path: dbPath },
      cacheDb: { path: join(stateDir, "cache.db") },
      blobs: { rootDir: join(stateDir, "blobs") },
      revitTransportLayer: transport,
      principalVerifier: { port: () => port },
    },
  });
  const { routes, services } = makePeAppLayer(
    {
      config,
      coreLayer,
      readRuntime,
      capabilities: { ...toDesktopCapabilities(config), revit: true },
      lifecycle: { handle },
      webRoot: null,
    },
    () => port,
  );
  const ctx = await settle(
    Layer.build(
      services.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
      ),
    ).pipe(Scope.provide(scope)),
  );
  const serviceLayer = Layer.succeedContext(ctx);
  const http = await settle(
    HttpRouter.toHttpEffect(routes.pipe(Layer.provide(serviceLayer))).pipe(Scope.provide(scope)),
  );
  const wss = new NodeWS.WebSocketServer({ noServer: true });
  server.on(
    "request",
    await settle(NodeHttpServer.makeHandler(http, { scope }).pipe(Effect.provide(serviceLayer))),
  );
  server.on(
    "upgrade",
    await settle(
      NodeHttpServer.makeUpgradeHandler(Effect.succeed(wss), http, { scope }).pipe(
        Effect.provide(serviceLayer),
      ),
    ),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as { port: number }).port;
  const fleet = Context.get(ctx, RevitFleet);
  return {
    port,
    rosters,
    feed,
    roster: () => settle(fleet.roster),
    close: async () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await settle(Scope.close(scope, Effect.exit(Effect.void) as never));
      closeSharedPeDb(dbPath);
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    },
  };
}

test("SCT-70: /pe/bridge carries only declared fields, in fleet order", async () => {
  const host = await boot();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${host.port}/pe/bridge`);
    const messages: Frame[] = [];
    ws.on("message", (data) => messages.push(JSON.parse(String(data)) as Frame));
    await once(ws, "open");
    await expect.poll(() => messages.length).toBeGreaterThanOrEqual(2);

    // Discover A, take its first inventory, then one change, then A leaves.
    await settle(Queue.offer(host.rosters, { sessions: [ref], complete: true }));
    await expect.poll(async () => (await host.roster()).sessions.length).toBe(1);
    await settle(Queue.offer(host.feed, frame("snapshot", 1, 1)));
    await expect.poll(async () => (await host.roster()).documents.length).toBe(1);
    await settle(Queue.offer(host.feed, frame("DocumentChanged", 2, 2)));
    const kind = (m: Frame) => (m.type === "bridge.snapshot" ? "snapshot" : m.event!.type);
    await expect.poll(() => messages.map(kind)).toContain("document-changed");
    // The `world` resource read answers the fleet's current roster event through the same names.
    const reading = await fetch(`http://127.0.0.1:${host.port}/pe/reads/value`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ read: "host.resource", args: { kind: "world" } }),
    });
    const envelope = (await reading.json()) as { value: Record<string, never> };
    expect(reading.status, JSON.stringify(envelope)).toBe(200);
    const { atMs, ...world } = envelope.value;
    expect(typeof atMs).toBe("number");
    expect(world.type).toBe("roster");
    const worldLeaked = undeclared({ type: "bridge.event", event: world });
    // A client that subscribes while A is live: its `bridge.snapshot` carries A's session row.
    const late = new WebSocket(`ws://127.0.0.1:${host.port}/pe/bridge`);
    const [first] = (await once(late, "message")) as [Buffer];
    late.close();
    const lateSnapshot = JSON.parse(String(first)) as Frame;
    expect(lateSnapshot.type).toBe("bridge.snapshot");
    expect(lateSnapshot.sessions).toHaveLength(1);
    expect(undeclared(lateSnapshot), "late bridge.snapshot session rows").toEqual([]);
    await settle(Queue.offer(host.rosters, { sessions: [], complete: true }));
    await expect.poll(() => messages.map(kind)).toContain("session-ended");
    ws.close();

    const kinds = messages.map(kind);
    const leaked = [...messages.flatMap(undeclared), ...worldLeaked.map((at) => `world:${at}`)];
    console.log("sct70.wire", JSON.stringify({ kinds, leaked }));
    expect(leaked).toEqual([]);
    // Wire order is the fleet's: snapshot first, a change after the roster that carries it,
    // the session's end after its change.
    expect(kinds[0]).toBe("snapshot");
    expect(kinds.indexOf("document-changed")).toBeGreaterThan(kinds.indexOf("roster"));
    expect(kinds.indexOf("session-ended")).toBeGreaterThan(kinds.indexOf("document-changed"));
    const changed = messages.find((m) => m.event?.type === "document-changed")!.event!;
    expect(changed.document).toMatchObject({ sessionId: "revit-a", act: { key: KEY, fence } });
    const ended = messages.find((m) => m.event?.type === "session-ended")!.event!;
    expect(ended).toEqual({ type: "session-ended", sessionId: "revit-a" });
  } finally {
    await host.close();
  }
}, 60_000);
