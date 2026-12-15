/**
 * SCT-65: a bare document key while discovery itself is incomplete, with only ONE visible session.
 * Discovery can omit an unreadable Revit process B (local/revit-discovery.ts) and still report
 * `complete: false`; the shared selection guard (fleet/revit-read.ts) only holds for >1 session.
 * A real host over real HTTP doors (`/actions`), real SQLite, real fleet intake and the real Rooms
 * commands; Revit is replaced only at the transport (roster + event feeds + `POST /op/run`), which
 * records every dispatch. Each step records dispatches, ledger rows, Work, and files on disk.
 */
import { NodeHttpServer } from "@effect/platform-node";
import {
  actionReceiptSchema,
  bindWork,
  documentKeySchema,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  ActionJournal,
  hostCoreLayer,
  Refused,
  RequestIdentity,
  resolveRoster,
  RevitFleet,
  RevitTransport,
  TransportLost,
  WorkRead,
  WorkWrite,
  writer,
  type FleetRoster,
  type RevitRoster,
  type RevitSessionRef,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { roomsWork } from "@pe/rooms-contract/product";
import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { MaxOpsBeforeYield } from "effect/Scheduler";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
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
import { settle } from "./effect-test.ts";

type S = "a" | "b";
/** One JSON line per step; `SCT65_EVIDENCE` names a file that also keeps passing cases' lines. */
const evidence = (line: object) => {
  const text = JSON.stringify(line);
  console.log("sct65.control", text);
  if (process.env.SCT65_EVIDENCE) appendFileSync(process.env.SCT65_EVIDENCE, text + "\n");
};
const KEY: DocumentKey = documentKeySchema.parse("sct65-model");
const encoder = new TextEncoder();
const fenceOf = (s: S) => ({ incarnationId: `inc-${s}`, openId: `open-${s}`, keyEpoch: 1 });
const ref = (s: S): RevitSessionRef => ({
  sessionId: `revit-${s}`,
  process: { id: s === "a" ? 6501 : 6502, startUtcUnixMs: 1_700_000_000_000, instanceId: s },
  year: 2026,
  sdkSessionId: `sdk-${s}`,
  buildStamp: "sct65",
  selector: { lane: "dev", serviceName: `sct65-${s}`, sourceRoot: null, installedRoot: null },
});
const snapshot = (s: S, holds: boolean, seq: number) =>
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
const answer = (key: string) =>
  key === "takeoffs.record-replacements"
    ? { regions: null, registry: null }
    : key === "rooms.draw"
      ? { uniqueId: "drawn-region", elementId: 7 }
      : { path: null };

/** `discovery` is the transport's first roster; A's first snapshot is always delivered. */
async function boot(discovery: { sessions: S[]; complete: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "pe-sct65-"));
  const stateDir = join(root, "state");
  const userHome = join(root, "user-home");
  const firmHome = join(root, "shared-drive", "Software", "Pe.Tools");
  for (const dir of [stateDir, userHome, firmHome]) mkdirSync(dir, { recursive: true });
  const previous = [process.env.PE_TOOLS_PRODUCT_HOME, process.env.PE_TOOLS_SHARED_ROOT];
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;

  const sent: Array<{ session: string; key: string; target: unknown }> = [];
  const rosters = await settle(Queue.unbounded<RevitRoster>());
  const toRoster = (d: { sessions: S[]; complete: boolean }): RevitRoster => ({
    sessions: d.sessions.map(ref),
    complete: d.complete,
  });
  // `null` ends the current feed (surfaced as a lost transport); the fleet reconnects to a fresh queue.
  const feeds: Record<S, Queue.Queue<string | null>> = {
    a: await settle(Queue.unbounded<string | null>()),
    b: await settle(Queue.unbounded<string | null>()),
  };
  await settle(Queue.offer(rosters, toRoster(discovery)));
  await settle(Queue.offer(feeds.a, snapshot("a", true, 1)));
  const transport = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.fromQueue(rosters),
      events: (sessionId) =>
        Stream.unwrap(
          Effect.sync(() =>
            Stream.fromQueue(feeds[sessionId === "revit-a" ? "a" : "b"]).pipe(
              Stream.flatMap((x) =>
                x === null
                  ? Stream.fail(new TransportLost({ sessionId, sent: "uncertain" }))
                  : Stream.succeed(x),
              ),
            ),
          ),
        ),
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
        shutdownToken: "sct65",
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
  await expect.poll(async () => (await roster()).sessions.length).toBe(discovery.sessions.length);

  const token = mintContext({ kind: "human", via: "cli" });
  const auth = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) };
  const by = await settle(
    writer({ requestId: "sct65", caller: { kind: "human", via: "cli" }, readOnly: false }).pipe(
      Effect.provideContext(ctx),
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
  const workRevision = async () =>
    (await settle(Context.get(ctx, WorkRead).get(rooms).pipe(Effect.provide(FeedDepsNoopLayer))))
      .revision as number;
  /** Re-stage the one draw so each case starts from a Work with a write to dispatch. */
  const stage = async () => {
    const revision = await workRevision();
    const w = await settle(
      Context.get(ctx, WorkWrite).put(rooms, { doc: seed, expectedRevision: revision }, by),
    );
    return { work: { key: rooms, revision: w.revision } };
  };
  const ledger = async () =>
    settle(
      Context.get(ctx, ActionJournal)
        .read({ document: KEY })
        .pipe(
          Effect.provide(FeedDepsNoopLayer),
          Effect.provideService(RequestIdentity, {
            requestId: "sct65-ledger",
            caller: { kind: "human", via: "cli" },
            readOnly: true,
          } as never),
        ),
    );
  const files = () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : [relative(root, join(dir, e.name))],
      );
    // The host's own SQLite state and its background bundled-Pod install live under the product
    // home; neither is an effect of a Rooms step.
    return [...walk(userHome), ...walk(join(root, "shared-drive"))]
      .filter((f) => !f.includes(".local-state") && !f.startsWith(join("user-home", "Pods")))
      .sort();
  };

  return {
    ctx,
    sent,
    roster,
    holders,
    stage,
    workRevision,
    ledger,
    files,
    auth,
    /** Transport reports a new discovery result (sessions visible + whether discovery is complete). */
    discover: async (d: { sessions: S[]; complete: boolean }) => {
      await settle(Queue.offer(rosters, toRoster(d)));
      await expect
        .poll(async () => {
          const r = await roster();
          return r.sessions.map((s) => s.sessionId).join(",");
        })
        .toBe(d.sessions.map((s) => `revit-${s}`).join(","));
    },
    feed: async (s: S, holds: boolean, seq: number) => {
      await settle(Queue.offer(feeds[s], snapshot(s, holds, seq)));
      await expect.poll(async () => await holders(`revit-${s}`)).toBe(+holds);
    },
    /** Lose A's event stream; later frames go to the fleet's reconnect. */
    loseA: async () => {
      const old = feeds.a;
      feeds.a = await settle(Queue.unbounded<string | null>());
      await settle(Queue.offer(old, null));
      await expect.poll(async () => (await roster()).complete).toBe(false);
    },
    close: async () => {
      retireContext(token);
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
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    },
    base: `http://127.0.0.1:${port}`,
  };
}

type H = Awaited<ReturnType<typeof boot>>;
type Target = { kind: "document"; key: DocumentKey; session?: string; fence?: object };
const keyOnly: Target = { kind: "document", key: KEY };
const exactA: Target = { kind: "document", key: KEY, session: "revit-a", fence: fenceOf("a") };
const staleA: Target = { ...exactA, fence: { ...fenceOf("a"), openId: "reopened" } };

/** One step through `/actions`: outcome, every dispatch it caused, and the persistent effects. */
async function act(
  h: H,
  c: string,
  stage: string,
  key: "rooms.draw.preview" | "rooms.draw",
  input: unknown,
  target: Target,
) {
  const from = h.sent.length;
  const work0 = await h.workRevision();
  const rows0 = (await h.ledger()).length;
  const files0 = new Set(h.files());
  const id = randomUUID();
  const post = await fetch(`${h.base}/actions`, {
    method: "POST",
    headers: h.auth,
    body: JSON.stringify({ id, key, input, target }),
  });
  let body: any = await post.text().then((t) => (t ? JSON.parse(t) : null));
  if (post.status === 202)
    for (;;) {
      const res = await fetch(`${h.base}/actions?id=${id}&wait=5000`, { headers: h.auth });
      const [row] = (await res.json()) as Array<{ state: string }>;
      if (row && row.state !== "running" && row.state !== "admitted") {
        body = row;
        break;
      }
    }
  const row = actionReceiptSchema.safeParse(body).data;
  const r = await h.roster();
  const out = {
    status: post.status,
    state: row?.state,
    problem: row
      ? (row as { problem?: string }).problem
      : (post.headers.get("x-pe-refusal") ?? body?.problem ?? body?.code),
    session: row?.target.kind === "document" ? row.target.session : undefined,
    dispatched: h.sent.slice(from).map((d) => ({ session: d.session, key: d.key })),
    effects: {
      ledgerRowsAdded: (await h.ledger()).length - rows0,
      workRevision: { before: work0, after: await h.workRevision() },
      filesAdded: h.files().filter((f) => !files0.has(f)),
    },
  };
  evidence({
    case: c,
    stage,
    roster: {
      sessions: r.sessions.map((s) => s.sessionId),
      holders: r.documents.map((d) => d.sessionId),
      complete: r.complete,
      discoveryIncomplete: r.discoveryIncomplete ?? false,
    },
    ...out,
  });
  return out;
}
type Out = Awaited<ReturnType<typeof act>>;
const sessionsOf = (o: Out) => [...new Set(o.dispatched.map((d) => d.session))];
const refusedQuiet = (o: Out, problem: string | RegExp) => {
  expect(o.state).not.toBe("succeeded");
  expect(o.problem).toMatch(problem);
  expect(o.dispatched).toEqual([]);
  expect(o.effects.workRevision.after).toBe(o.effects.workRevision.before);
};
const succeededOnA = (o: Out, nativeKey: string) => {
  expect(o.state, JSON.stringify(o)).toBe("succeeded");
  expect(o.session).toBe("revit-a");
  expect(sessionsOf(o)).toEqual(["revit-a"]);
  expect(o.dispatched.map((d) => d.key)).toContain(nativeKey);
};
const PREVIEW_NATIVE = "takeoffs.record-replacements";

async function run(discovery: { sessions: S[]; complete: boolean }, body: (h: H) => Promise<void>) {
  const h = await boot(discovery);
  try {
    await body(h);
    // Invariant across every case: B never receives a dispatch.
    expect(h.sent.filter((d) => d.session === "revit-b")).toEqual([]);
    // No settings, home or project file is written by any step.
    expect(h.files()).toEqual([]);
  } finally {
    await h.close();
  }
}

test("SCT-65 a: incomplete discovery with one visible A refuses a bare key for preview and draw", async () => {
  await run({ sessions: ["a"], complete: false }, async (h) => {
    expect((await h.roster()).complete).toBe(false);
    expect((await h.roster()).discoveryIncomplete).toBe(true);
    const draw = await h.stage();
    const preview = await act(h, "a", "bare-preview", "rooms.draw.preview", draw, keyOnly);
    const drawn = await act(h, "a", "bare-draw", "rooms.draw", draw, keyOnly);
    // Draw alone, after an exact preview exists: the draw step itself must hold, not only preview.
    const draw2 = await h.stage();
    await act(h, "a", "exact-preview-for-draw", "rooms.draw.preview", draw2, exactA);
    const drawnAfterExact = await act(
      h,
      "a",
      "bare-draw-after-exact-preview",
      "rooms.draw",
      draw2,
      keyOnly,
    );
    refusedQuiet(preview, "document-inventory-incomplete");
    refusedQuiet(drawn, "document-inventory-incomplete");
    refusedQuiet(drawnAfterExact, "document-inventory-incomplete");
  });
});

test("SCT-65 b: a known-complete sole session whose stream was lost still binds a bare key", async () => {
  await run({ sessions: ["a"], complete: true }, async (h) => {
    await h.loseA();
    const r = await h.roster();
    // Same visible shape as (a) at the selection boundary: one session, A's opening, incomplete.
    evidence({
      case: "b",
      stage: "roster-after-lost-stream",
      sessions: r.sessions.map((s) => s.sessionId),
      holders: r.documents.map((d) => d.sessionId),
      complete: r.complete,
      discoveryIncomplete: r.discoveryIncomplete ?? false,
    });
    // A lost stream on a known sole session is not unknown discovery.
    expect(r.discoveryIncomplete).toBeUndefined();
    const draw = await h.stage();
    const preview = await act(h, "b", "bare-preview", "rooms.draw.preview", draw, keyOnly);
    succeededOnA(preview, PREVIEW_NATIVE);
    const drawn = await act(h, "b", "bare-draw", "rooms.draw", draw, keyOnly);
    succeededOnA(drawn, "rooms.draw");
    expect(drawn.effects.workRevision.after).toBeGreaterThan(drawn.effects.workRevision.before);
  });
});

test("SCT-65 c+d: under incomplete discovery the exact opening works and a stale fence refuses", async () => {
  await run({ sessions: ["a"], complete: false }, async (h) => {
    const draw = await h.stage();
    const preview = await act(h, "c", "exact-preview", "rooms.draw.preview", draw, exactA);
    succeededOnA(preview, PREVIEW_NATIVE);
    const drawn = await act(h, "c", "exact-draw", "rooms.draw", draw, exactA);
    succeededOnA(drawn, "rooms.draw");
    expect(drawn.effects.workRevision.after).toBeGreaterThan(drawn.effects.workRevision.before);

    const draw2 = await h.stage();
    const stalePreview = await act(h, "d", "stale-preview", "rooms.draw.preview", draw2, staleA);
    refusedQuiet(stalePreview, "target.document-closed");
    const staleDraw = await act(h, "d", "stale-draw", "rooms.draw", draw2, staleA);
    refusedQuiet(staleDraw, "target.document-closed");
  });
});

test("SCT-65 e: a second visible session with no inventory refuses a bare key", async () => {
  await run({ sessions: ["a", "b"], complete: true }, async (h) => {
    expect((await h.roster()).complete).toBe(false);
    const draw = await h.stage();
    refusedQuiet(
      await act(h, "e", "bare-preview", "rooms.draw.preview", draw, keyOnly),
      "document-inventory-incomplete",
    );
    refusedQuiet(
      await act(h, "e", "bare-draw", "rooms.draw", draw, keyOnly),
      "document-inventory-incomplete",
    );
  });
});

test("SCT-65 f: a key held by A and B is ambiguous by bare key; the exact opening still binds A", async () => {
  await run({ sessions: ["a", "b"], complete: true }, async (h) => {
    await h.feed("b", true, 1);
    expect((await h.roster()).complete).toBe(true);
    const draw = await h.stage();
    refusedQuiet(
      await act(h, "f", "bare-preview", "rooms.draw.preview", draw, keyOnly),
      "target.ambiguous",
    );
    refusedQuiet(await act(h, "f", "bare-draw", "rooms.draw", draw, keyOnly), "target.ambiguous");
    succeededOnA(
      await act(h, "f", "exact-preview", "rooms.draw.preview", draw, exactA),
      PREVIEW_NATIVE,
    );
    succeededOnA(await act(h, "f", "exact-draw", "rooms.draw", draw, exactA), "rooms.draw");
  });
});

test("SCT-65 g: recovery — discovery completes and authoritative snapshots arrive", async () => {
  await run({ sessions: ["a"], complete: false }, async (h) => {
    await h.discover({ sessions: ["a"], complete: true });
    await expect.poll(async () => (await h.roster()).complete).toBe(true);
    const draw = await h.stage();
    succeededOnA(
      await act(h, "g", "complete-bare-preview", "rooms.draw.preview", draw, keyOnly),
      PREVIEW_NATIVE,
    );
    succeededOnA(
      await act(h, "g", "complete-bare-draw", "rooms.draw", draw, keyOnly),
      "rooms.draw",
    );

    // The unreadable B becomes readable: visible, then its authoritative empty inventory lands.
    await h.discover({ sessions: ["a", "b"], complete: true });
    await h.feed("b", false, 1);
    await expect.poll(async () => (await h.roster()).complete).toBe(true);
    const draw2 = await h.stage();
    succeededOnA(
      await act(h, "g", "b-empty-bare-preview", "rooms.draw.preview", draw2, keyOnly),
      PREVIEW_NATIVE,
    );
    succeededOnA(
      await act(h, "g", "b-empty-bare-draw", "rooms.draw", draw2, keyOnly),
      "rooms.draw",
    );
  });
});

test("SCT-65 h1: discovery goes incomplete between a bare-key preview and its draw", async () => {
  await run({ sessions: ["a"], complete: true }, async (h) => {
    const draw = await h.stage();
    succeededOnA(
      await act(h, "h1", "complete-bare-preview", "rooms.draw.preview", draw, keyOnly),
      PREVIEW_NATIVE,
    );
    await h.discover({ sessions: ["a"], complete: false });
    await expect.poll(async () => (await h.roster()).complete).toBe(false);
    const bare = await act(h, "h1", "incomplete-bare-draw", "rooms.draw", draw, keyOnly);
    // A discovery change moves every opening's mark, so the earlier plan is stale even when exact.
    const exactOld = await act(
      h,
      "h1",
      "incomplete-exact-draw-old-plan",
      "rooms.draw",
      draw,
      exactA,
    );
    const exactPreview = await act(
      h,
      "h1",
      "incomplete-exact-preview",
      "rooms.draw.preview",
      draw,
      exactA,
    );
    const exactDraw = await act(h, "h1", "incomplete-exact-draw", "rooms.draw", draw, exactA);
    refusedQuiet(exactOld, "preview.stale");
    succeededOnA(exactPreview, PREVIEW_NATIVE);
    succeededOnA(exactDraw, "rooms.draw");
    refusedQuiet(bare, "document-inventory-incomplete");
  });
});

test("SCT-65 h2: a bare-key preview under incomplete discovery is not a plan a later draw can use", async () => {
  await run({ sessions: ["a"], complete: false }, async (h) => {
    const draw = await h.stage();
    const preview = await act(
      h,
      "h2",
      "incomplete-bare-preview",
      "rooms.draw.preview",
      draw,
      keyOnly,
    );
    await h.discover({ sessions: ["a"], complete: true });
    await expect.poll(async () => (await h.roster()).complete).toBe(true);
    const drawn = await act(h, "h2", "complete-bare-draw", "rooms.draw", draw, keyOnly);
    refusedQuiet(preview, "document-inventory-incomplete");
    refusedQuiet(drawn, "preview.stale");
    // A fresh plan once discovery is complete applies normally.
    succeededOnA(
      await act(h, "h2", "complete-bare-preview", "rooms.draw.preview", draw, keyOnly),
      PREVIEW_NATIVE,
    );
    succeededOnA(
      await act(h, "h2", "complete-bare-draw-2", "rooms.draw", draw, keyOnly),
      "rooms.draw",
    );
  });
});

/**
 * The registration gap. When an unreadable B becomes readable, the transport reports {A, B,
 * complete}. Before the follow-up fix the fleet marked discovery complete and published before
 * registering B, so a roster {A, complete} existed for a moment. Real fleet + real intake
 * (`hostCoreLayer`, `:memory:` SQLite), Revit only at the transport. An observer fiber resolves a
 * bare key against the live roster every turn. `maxOps` makes the scheduler preempt every fiber
 * after that many operations, which sweeps the preemption point across the transition. No sleeps
 * in the observed window.
 */
const gapProbe = (maxOps: number | undefined, iterations: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const mem = createInMemoryTestLayer({ serviceName: "sct65-gap" });
      const ctx = yield* Layer.build(hostCoreLayer().pipe(Layer.provideMerge(mem.layer)));
      const fleet = Context.get(ctx, RevitFleet);
      const [A, B] = [ref("a"), ref("b")];
      const shape = (r: FleetRoster) => ({
        sessions: r.sessions.map((s) => s.sessionId),
        complete: r.complete,
        discoveryIncomplete: r.discoveryIncomplete ?? false,
      });
      let phase: "steady" | "window" = "steady";
      const until = (p: (r: FleetRoster) => boolean) =>
        Effect.gen(function* () {
          // Yield-only first; then allow real time for a stream reconnect (500 ms) during setup.
          for (let i = 0; i < 1_400; i++) {
            if (p(yield* fleet.roster)) return;
            yield* i < 1_000 ? Effect.yieldNow : Effect.sleep("5 millis");
          }
          throw new Error(`roster never settled: ${JSON.stringify(shape(yield* fleet.roster))}`);
        });

      yield* mem.controls.revit.setRoster({ sessions: [A], complete: true });
      yield* until((r) => r.sessions.length === 1);
      for (let i = 0; i < 1_400 && (yield* fleet.roster).documents.length === 0; i++) {
        yield* mem.controls.revit.pushEvent("revit-a", snapshot("a", true, 1));
        yield* i < 1_000 ? Effect.yieldNow : Effect.sleep("5 millis");
      }
      yield* until((r) => r.complete && r.documents.length === 1);

      // Positive control: in steady state the bare key binds A's opening.
      const steady = resolveRoster(yield* fleet.roster, { documentKey: KEY }, "command");
      const steadyBindsA = !(steady instanceof Refused) && steady.sessionId === "revit-a";
      const live = {
        reads: 0,
        inGap: 0,
        bound: [] as unknown[],
        problems: {} as Record<string, number>,
      };
      const published: unknown[] = [];
      yield* fleet.events.pipe(
        Stream.runForEach((e) =>
          Effect.sync(() => {
            if (e.type !== "roster" || phase === "steady") return;
            const s = shape(e.roster);
            if (!s.sessions.includes("revit-b") && !s.discoveryIncomplete) published.push(s);
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Effect.forever(
        Effect.gen(function* () {
          const r = yield* fleet.roster;
          live.reads++;
          if (phase === "window" && !r.sessions.some((s) => s.sessionId === "revit-b")) {
            live.inGap++;
            const got = resolveRoster(r, { documentKey: KEY }, "command");
            if (got instanceof Refused)
              live.problems[got.problem] = (live.problems[got.problem] ?? 0) + 1;
            else live.bound.push(shape(r));
          }
          yield* Effect.yieldNow;
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      for (let i = 0; i < iterations; i++) {
        yield* mem.controls.revit.setRoster({ sessions: [A], complete: false });
        yield* until((r) => r.discoveryIncomplete === true);
        for (let k = 0; k < 8; k++) yield* Effect.yieldNow;
        phase = "window";
        yield* mem.controls.revit.setRoster({ sessions: [A, B], complete: true });
        yield* until((r) => r.sessions.length === 2);
        for (let k = 0; k < 8; k++) yield* Effect.yieldNow;
        phase = "steady";
        yield* mem.controls.revit.setRoster({ sessions: [A], complete: true });
        yield* until((r) => r.sessions.length === 1 && !r.discoveryIncomplete);
      }
      const result = {
        maxOpsBeforeYield: maxOps ?? "default",
        iterations,
        observerReads: live.reads,
        steadyBindsA,
        observerReadsWithBAbsent: live.inGap,
        gapRefusals: live.problems,
        bareKeyBoundInGap: live.bound.length,
        firstBound: live.bound[0] ?? null,
        publishedCompleteRostersWithoutB: published.length,
      };
      evidence({ case: "gap", ...result });
      return result;
    }),
  ).pipe(maxOps === undefined ? (e) => e : Effect.provideService(MaxOpsBeforeYield, maxOps));

test("SCT-65 gap: a bare key never binds while a newly readable B is being registered", async () => {
  // Forced preemption at every small budget sweeps the preemption point across the transition.
  let exercised = 0;
  for (let n = 1; n <= 64; n++) {
    const r = await settle(gapProbe(n, 25));
    const at = JSON.stringify(r);
    expect(r.steadyBindsA, at).toBe(true);
    expect(r.bareKeyBoundInGap, at).toBe(0);
    // Every read inside the window refuses for the right reason: discovery is not yet known.
    expect(
      Object.keys(r.gapRefusals).filter((p) => p !== "document-inventory-incomplete"),
      at,
    ).toEqual([]);
    exercised += r.observerReadsWithBAbsent;
  }
  expect(exercised).toBeGreaterThan(0);
  // Production scheduler budget: the gap's own roster must never be published either.
  const base = await settle(gapProbe(undefined, 500));
  expect(base.steadyBindsA).toBe(true);
  expect(base.bareKeyBoundInGap).toBe(0);
  expect(base.publishedCompleteRostersWithoutB).toBe(0);
}, 600_000);
