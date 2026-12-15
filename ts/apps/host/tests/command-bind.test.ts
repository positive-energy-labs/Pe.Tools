/**
 * SCT-56: the shared command binding (`resolveOpenDocument`) picks a document by bare key.
 * A real host over real HTTP doors (`/actions`, `/call`), real SQLite, real fleet intake and the
 * real command registry; Revit is replaced only at the bridge wire, which records every
 * `POST /op/run`. Session A is warm; B is discovered and its first snapshot is withheld, so
 * `roster.complete` is false and B may hold the same key.
 */
import { NodeHttpServer } from "@effect/platform-node";
import {
  actionReceiptSchema,
  bindWork,
  documentKeySchema,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import {
  HOST_CONTEXT_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  RevitFleet,
  RevitTransport,
  WorkWrite,
  writer,
  type RevitRoster,
  type RevitSessionRef,
} from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { roomsWork } from "@pe/rooms-contract/product";
import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { type DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { HOST_RPC_DOCUMENT_FENCE_HEADER } from "../src/session-inventory.ts";
import { settle } from "./effect-test.ts";

const KEY: DocumentKey = documentKeySchema.parse("sct56-model");
const encoder = new TextEncoder();
const fenceOf = (s: "a" | "b") => ({ incarnationId: `inc-${s}`, openId: `open-${s}`, keyEpoch: 1 });
const ref = (s: "a" | "b"): RevitSessionRef => ({
  sessionId: `revit-${s}`,
  process: { id: s === "a" ? 5601 : 5602, startUtcUnixMs: 1_700_000_000_000, instanceId: s },
  year: 2026,
  sdkSessionId: `sdk-${s}`,
  buildStamp: "sct56",
  selector: { lane: "dev", serviceName: `sct56-${s}`, sourceRoot: null, installedRoot: null },
});
const snapshot = (s: "a" | "b", holds: boolean, seq: number) =>
  JSON.stringify({
    event: "snapshot",
    incarnationId: fenceOf(s).incarnationId,
    seq,
    documents: holds
      ? [
          {
            openId: fenceOf(s).openId,
            key: KEY,
            fence: fenceOf(s),
            title: "Model.rvt",
            path: `C:/models/${s}/Model.rvt`,
            isActive: true,
            isFamilyDocument: false,
            changeRevision: seq,
            projectHome: null,
          },
        ]
      : [],
  });
const takeoffReply = {
  reading: { at: "C:/models/a/Model.rvt", version: null, observedAt: "2026-01-02T03:04:05.000Z" },
  snapshot: { status: { systems: [] }, zoneFrs: [], regionsByZone: {} },
};
const answer = (key: string) =>
  key === "takeoffs.record-replacements"
    ? { regions: null, registry: null }
    : key === "rooms.draw"
      ? { uniqueId: "drawn-region", elementId: 7 }
      : key === "takeoffs.snapshot"
        ? takeoffReply
        : key === "revit.catalog.project-index"
          ? {
              summary: {
                levelCount: 0,
                sheetCount: 0,
                viewCount: 0,
                scheduleCount: 0,
                categoryCount: 0,
                familyCount: 0,
                truncated: false,
              },
              levels: [],
              sheets: [],
              views: [],
              schedules: [],
              categories: [],
              families: [],
              browserOrganizations: [],
              issues: [],
            }
          : { path: null };

async function boot() {
  const root = mkdtempSync(join(tmpdir(), "pe-sct56-"));
  const stateDir = join(root, "state");
  const userHome = join(root, "user-home");
  const firmHome = join(root, "shared-drive", "Software", "Pe.Tools");
  for (const dir of [stateDir, userHome, firmHome]) mkdirSync(dir, { recursive: true });
  const previous = [process.env.PE_TOOLS_PRODUCT_HOME, process.env.PE_TOOLS_SHARED_ROOT];
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;

  const sent: Array<{ session: string; key: string; target: unknown }> = [];
  const rosters = await settle(Queue.unbounded<RevitRoster>());
  const feeds = {
    a: await settle(Queue.unbounded<string>()),
    b: await settle(Queue.unbounded<string>()),
  };
  await settle(Queue.offer(rosters, { sessions: [ref("a")], complete: true }));
  await settle(Queue.offer(feeds.a, snapshot("a", true, 1)));
  const transport = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.fromQueue(rosters),
      events: (sessionId) => Stream.fromQueue(sessionId === "revit-a" ? feeds.a : feeds.b),
      exchange: (session, request) =>
        Effect.sync(() => {
          const { key, requestId, target } = JSON.parse(request.body ?? "{}");
          if (request.method === "POST" && request.path === "/op/run")
            sent.push({ session, key, target });
          const reply = { key, requestId, ranOn: target, verdict: "ok", result: answer(key) };
          return { status: 200, body: encoder.encode(JSON.stringify(reply)) };
        }),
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
  const readRuntime: DesktopReadRuntime = {};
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
  server.on(
    "request",
    await settle(NodeHttpServer.makeHandler(http, { scope }).pipe(Effect.provide(serviceLayer))),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as { port: number }).port;
  Deferred.doneUnsafe(
    handle,
    Effect.succeed({
      serviceFile: {
        pid: process.pid,
        port,
        serviceName: config.serviceName,
        shutdownToken: "sct56",
        startedAtUtc: new Date().toISOString(),
        version: "0.0.0-test",
        contractVersion: 1,
        lane: config.lane,
        executablePath: process.execPath,
      },
      release: async () => {},
    } as unknown as ServiceHostHandle),
  );

  const fleet = Context.get(ctx, RevitFleet);
  const roster = () => settle(fleet.roster);
  const holders = async (session: string) =>
    (await roster()).documents.filter((d) => d.sessionId === session && d.act.key === KEY).length;
  await expect.poll(() => holders("revit-a")).toBe(1);
  return {
    base: `http://127.0.0.1:${port}`,
    ctx,
    sent,
    roster,
    discoverB: async () => {
      await settle(Queue.offer(rosters, { sessions: [ref("a"), ref("b")], complete: true }));
      await expect.poll(async () => (await roster()).sessions.length).toBe(2);
      expect((await roster()).complete).toBe(false);
    },
    releaseB: async (holds: boolean, seq: number) => {
      await settle(Queue.offer(feeds.b, snapshot("b", holds, seq)));
      await expect
        .poll(async () => (await roster()).complete && (await holders("revit-b")) === +holds)
        .toBe(true);
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await settle(Scope.close(scope, Effect.exit(Effect.void) as never));
      for (const [name, old] of [
        ["PE_TOOLS_PRODUCT_HOME", previous[0]],
        ["PE_TOOLS_SHARED_ROOT", previous[1]],
      ] as const)
        if (old === undefined) delete process.env[name];
        else process.env[name] = old;
      closeSharedPeDb(dbPath);
      // ponytail: Windows may still hold a SQLite file here (baseline EPERM); never mask the verdict.
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    },
  };
}

type Target = { kind: "document"; key: DocumentKey; session?: string; fence?: object };

test("SCT-56 the shared command binding refuses a bare key while another session's inventory is unknown", async () => {
  const h = await boot();
  const token = mintContext({ kind: "human", via: "cli" });
  const auth = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) };
  try {
    const keyOnly: Target = { kind: "document", key: KEY };
    const exactA: Target = { kind: "document", key: KEY, session: "revit-a", fence: fenceOf("a") };
    const fenceA: Target = { kind: "document", key: KEY, fence: fenceOf("a") };
    const sessionA: Target = { kind: "document", key: KEY, session: "revit-a" };
    const staleA: Target = { ...exactA, fence: { ...fenceOf("a"), openId: "reopened" } };

    /** One stage: what came back, every dispatch it caused, and whether a ledger row succeeded. */
    const observe = async (stage: string, run: () => Promise<{ status: number; body: any }>) => {
      const from = h.sent.length;
      const { status, body } = await run();
      const dispatched = h.sent.slice(from);
      const row = actionReceiptSchema.safeParse(body).data;
      const out = {
        status,
        state: row?.state,
        problem: row ? (row as { problem?: string }).problem : (body?.problem ?? body?.code),
        session: row?.target.kind === "document" ? row.target.session : undefined,
        dispatched,
      };
      console.log(
        "sct56.control",
        JSON.stringify({ stage, complete: (await h.roster()).complete, ...out }),
      );
      return out;
    };
    const post = async (path: string, body: unknown, headers: Record<string, string> = auth) => {
      const res = await fetch(`${h.base}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const text = await res.text();
      const parsed = text ? JSON.parse(text) : null;
      return {
        status: res.status,
        body:
          parsed && res.headers.get("x-pe-refusal")
            ? { ...parsed, problem: res.headers.get("x-pe-refusal") }
            : parsed,
      };
    };
    const journal = async (id: string) => {
      for (;;) {
        const res = await fetch(`${h.base}/actions?id=${id}&wait=5000`, { headers: auth });
        const [row] = (await res.json()) as Array<{ state: string }>;
        if (row && row.state !== "running" && row.state !== "admitted") return row;
      }
    };
    /** `/actions`: the door product commands are admitted through. */
    const action = (stage: string, key: string, input: unknown, target: Target) =>
      observe(stage, async () => {
        const id = randomUUID();
        const res = await post("/actions", { id, key, input, target });
        if (res.status === 202) return { status: 200, body: await journal(id) };
        return res;
      });
    /** `/call` naming the document through target headers only. */
    const call = (stage: string, key: string, request: unknown, target: Target) =>
      observe(stage, () =>
        post(
          "/call",
          { key, request },
          {
            ...auth,
            [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(target.key),
            ...(target.session && { [HOST_RPC_BRIDGE_SESSION_HEADER]: target.session }),
            ...(target.fence && {
              [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(JSON.stringify(target.fence)),
            }),
          },
        ),
      );
    const script = { source: "return 1;", permissionMode: "ReadOnly" };

    // Rooms Work with one staged draw, so `rooms.draw` has a write to dispatch.
    const by = await settle(
      writer({ requestId: "sct56", caller: { kind: "human", via: "cli" }, readOnly: false }).pipe(
        Effect.provideContext(h.ctx),
      ),
    );
    const rooms = bindWork("rooms", KEY);
    const seed = roomsWork.schema.parse({
      writeIntent: {
        "rooms.draw": {
          edit: {
            by: "human",
            value: {
              view: "view-1",
              loops: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
              name: "Zone",
            },
          },
        },
      },
    });
    const work = await settle(
      Context.get(h.ctx, WorkWrite).put(rooms, { doc: seed, expectedRevision: 0 }, by),
    );
    const draw = { work: { key: rooms, revision: work.revision } };
    const dispatchedTo = (out: { dispatched: Array<{ session: string }> }) => [
      ...new Set(out.dispatched.map((d) => d.session)),
    ];

    // Single session: a bare key binds A's one opening.
    const sole = await action("sole-refresh-key-only", "ducts.refresh", {}, keyOnly);
    expect(sole).toMatchObject({ state: "succeeded", session: "revit-a" });
    expect(
      dispatchedTo(await call("sole-script-key-only", "scripting.execute", script, keyOnly)),
    ).toEqual(["revit-a"]);

    await h.discoverB();
    // The hazard: every path into the binding with a bare key, B's documents still unknown.
    const refresh = await action("withheld-refresh-key-only", "ducts.refresh", {}, keyOnly);
    const preview = await action(
      "withheld-draw-preview-key-only",
      "rooms.draw.preview",
      draw,
      keyOnly,
    );
    const drawn = await action("withheld-draw-key-only", "rooms.draw", draw, keyOnly);
    const scripted = await call("withheld-script-key-only", "scripting.execute", script, keyOnly);
    const taken = await call("withheld-takeoff-key-only", "takeoffs.snapshot", {}, keyOnly);
    const saved = await post("/call", { key: "takeoffs.saved", request: {} });
    console.log("sct56.control", JSON.stringify({ stage: "withheld-saved-takeoffs", ...saved }));
    for (const out of [refresh, preview, drawn, scripted, taken]) {
      expect(out.state).not.toBe("succeeded");
      expect(out.problem).toBe("document-inventory-incomplete");
      expect(out.dispatched).toEqual([]);
    }
    expect(saved.body).toEqual([]);

    // Preserved during the window: a named session, a fence alone, both; a stale opening refuses.
    const bySession = await action("withheld-refresh-session", "ducts.refresh", {}, sessionA);
    expect(bySession).toMatchObject({ state: "succeeded", session: "revit-a" });
    const byFence = await action("withheld-refresh-fence", "ducts.refresh", {}, fenceA);
    expect(byFence).toMatchObject({ state: "succeeded", session: "revit-a" });
    const exactPreview = await action(
      "withheld-draw-preview-exact",
      "rooms.draw.preview",
      draw,
      exactA,
    );
    expect(exactPreview.state).toBe("succeeded");
    const exactDraw = await action("withheld-draw-exact", "rooms.draw", draw, exactA);
    expect(exactDraw.state).toBe("succeeded");
    expect(exactDraw.dispatched.map((d) => d.key)).toContain("rooms.draw");
    expect(dispatchedTo(exactDraw)).toEqual(["revit-a"]);
    expect(
      dispatchedTo(await call("withheld-script-exact", "scripting.execute", script, exactA)),
    ).toEqual(["revit-a"]);
    const stale = await action("withheld-refresh-stale", "ducts.refresh", {}, staleA);
    expect(stale).toMatchObject({ problem: "target.document-closed", dispatched: [] });
    expect(stale.state).not.toBe("succeeded");

    // Recovery: B's authoritative (empty) snapshot arrives, and the bare key binds A again.
    await h.releaseB(false, 1);
    const recovered = await action("released-refresh-key-only", "ducts.refresh", {}, keyOnly);
    expect(recovered).toMatchObject({ state: "succeeded", session: "revit-a" });
    expect(
      dispatchedTo(await call("released-script-key-only", "scripting.execute", script, keyOnly)),
    ).toEqual(["revit-a"]);

    // B now holds the same key: the bare key is ambiguous; the exact opening still binds A.
    await h.releaseB(true, 2);
    const dup = await action("duplicate-refresh-key-only", "ducts.refresh", {}, keyOnly);
    expect(dup).toMatchObject({ problem: "target.ambiguous", dispatched: [] });
    expect(dup.state).not.toBe("succeeded");
    const dupExact = await action("duplicate-refresh-exact", "ducts.refresh", {}, exactA);
    expect(dupExact).toMatchObject({ state: "succeeded", session: "revit-a" });

    expect(h.sent.filter((d) => d.session === "revit-b")).toEqual([]);
  } finally {
    retireContext(token);
    await h.close();
  }
});
