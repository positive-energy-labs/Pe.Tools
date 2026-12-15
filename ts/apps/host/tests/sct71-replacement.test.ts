/**
 * SCT-71: a bare document key while a Revit session is being REPLACED and discovery stays complete.
 * The transport reports {A, C} -> {A, B} (a different session id) or {A, B1} -> {A, B2} (same id,
 * new process incarnation); the replacement holds the same key as A. Until the replacement is
 * registered, no roster may claim to be complete with A alone. A real host over real HTTP
 * `/actions`, real SQLite, real fleet intake and the real Rooms commands; Revit is replaced only at
 * the transport, whose old event stream closes slowly (a gate) so the fleet is observably mid-swap.
 * No sleeps: every step waits on a fleet or transport signal.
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
  RequestIdentity,
  RevitFleet,
  RevitTransport,
  TransportLost,
  WorkRead,
  WorkWrite,
  writer,
  type RevitRoster,
  type RevitSessionRef,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { roomsWork } from "@pe/rooms-contract/product";
import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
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
import { settle } from "./effect-test.ts";

const TAGS = ["a", "b1", "b2", "c"] as const;
type Tag = (typeof TAGS)[number];
/** One JSON line per step; `SCT71_EVIDENCE` names a file that also keeps passing cases' lines. */
const evidence = (line: object) => {
  const text = JSON.stringify(line);
  console.log("sct71.control", text);
  if (process.env.SCT71_EVIDENCE) appendFileSync(process.env.SCT71_EVIDENCE, text + "\n");
};
const KEY: DocumentKey = documentKeySchema.parse("sct71-model");
const encoder = new TextEncoder();
const sessionOf: Record<Tag, string> = { a: "revit-a", b1: "revit-b", b2: "revit-b", c: "revit-c" };
const pidOf: Record<Tag, number> = { a: 7101, b1: 7102, b2: 7103, c: 7104 };
const fenceOf = (t: Tag) => ({ incarnationId: `inc-${t}`, openId: `open-${t}`, keyEpoch: 1 });
const ref = (t: Tag): RevitSessionRef => ({
  sessionId: sessionOf[t],
  process: { id: pidOf[t], startUtcUnixMs: 1_700_000_000_000 + pidOf[t], instanceId: t },
  year: 2026,
  sdkSessionId: `sdk-${t}`,
  buildStamp: "sct71",
  selector: { lane: "dev", serviceName: `sct71-${t}`, sourceRoot: null, installedRoot: null },
});
const snapshot = (s: Tag, holds: boolean, seq: number) =>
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

/** `initial` incarnations are discovered complete; A holds the key, the others hold nothing. */
async function boot(initial: Tag[]) {
  const root = mkdtempSync(join(tmpdir(), "pe-sct71-"));
  const stateDir = join(root, "state");
  const userHome = join(root, "user-home");
  const firmHome = join(root, "shared-drive", "Software", "Pe.Tools");
  for (const dir of [stateDir, userHome, firmHome]) mkdirSync(dir, { recursive: true });
  const previous = [process.env.PE_TOOLS_PRODUCT_HOME, process.env.PE_TOOLS_SHARED_ROOT];
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;

  const sent: Array<{ session: string; key: string; target: unknown }> = [];
  const rosters = await settle(Queue.unbounded<RevitRoster>());
  // One feed per incarnation. The transport serves a session id's events from its current one.
  const feeds = new Map<Tag, Queue.Queue<string | null>>();
  for (const t of TAGS) feeds.set(t, await settle(Queue.unbounded<string | null>()));
  const feedOf = (t: Tag) => feeds.get(t)!;
  const current = new Map<string, Tag>();
  // An incarnation whose stream teardown waits on a gate (a slow SSE close), so the fleet stays
  // inside `stopSession` for it until the test releases the gate.
  const holds = new Map<Tag, { entered: Deferred.Deferred<void>; gate: Deferred.Deferred<void> }>();
  const offer = (tags: Tag[], complete: boolean) => {
    for (const t of tags) current.set(ref(t).sessionId, t);
    return settle(Queue.offer(rosters, { sessions: tags.map(ref), complete }));
  };
  await offer(initial, true);
  for (const t of initial) await settle(Queue.offer(feedOf(t), snapshot(t, t === "a", 1)));
  const transport = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.fromQueue(rosters),
      events: (sessionId) =>
        Stream.unwrap(
          Effect.sync(() => {
            const t = current.get(sessionId)!;
            return Stream.fromQueue(feedOf(t)).pipe(
              Stream.flatMap((x) =>
                x === null
                  ? Stream.fail(new TransportLost({ sessionId, sent: "uncertain" }))
                  : Stream.succeed(x),
              ),
              Stream.ensuring(
                Effect.suspend(() => {
                  const hold = holds.get(t);
                  return hold
                    ? Deferred.succeed(hold.entered, undefined).pipe(
                        Effect.andThen(Deferred.await(hold.gate)),
                      )
                    : Effect.void;
                }),
              ),
            );
          }),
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
        shutdownToken: "sct71",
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
  const token = mintContext({ kind: "human", via: "cli" });
  const auth = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) };
  const by = await settle(
    writer({ requestId: "sct71", caller: { kind: "human", via: "cli" }, readOnly: false }).pipe(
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
            requestId: "sct71-ledger",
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
    /** The transport now reports exactly these incarnations, discovery complete. */
    offer: async (tags: Tag[]) => {
      await offer(tags, true);
    },
    feed: async (t: Tag, holds: boolean, seq: number) => {
      await settle(Queue.offer(feedOf(t), snapshot(t, holds, seq)));
    },
    /** Make `t`'s stream teardown wait; resolves once the fleet is stopping `t`. */
    hold: async (t: Tag) => {
      const hold = {
        entered: await settle(Deferred.make<void>()),
        gate: await settle(Deferred.make<void>()),
      };
      holds.set(t, hold);
      return {
        entered: () => settle(Deferred.await(hold.entered)),
        release: () => settle(Deferred.succeed(hold.gate, undefined)),
      };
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
    error: row && "error" in row ? row.error : body?.error?.message,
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

/** Wait for the live roster: who is registered, who holds the key, and whether it is complete. */
const settled = async (h: H, sessions: string[], holders: string[], complete: boolean) => {
  await expect
    .poll(async () => {
      const r = await h.roster();
      return JSON.stringify({
        sessions: r.sessions.map((s) => s.sessionId),
        holders: r.documents.filter((d) => d.act.key === KEY).map((d) => d.sessionId),
        complete: r.complete,
      });
    })
    .toBe(JSON.stringify({ sessions, holders, complete }));
};

/**
 * `from` holds the key next to A; the transport replaces it with `to` (which will also hold the
 * key) while discovery stays complete. The old stream closes slowly, so the fleet is mid-swap.
 */
async function replacement(c: string, from: Tag, to: Tag) {
  const h = await boot(["a"]);
  try {
    // Settled sole holder: a bare key binds A.
    let draw = await h.stage();
    succeededOnA(
      await act(h, c, "sole-bare-preview", "rooms.draw.preview", draw, keyOnly),
      PREVIEW_NATIVE,
    );
    succeededOnA(await act(h, c, "sole-bare-draw", "rooms.draw", draw, keyOnly), "rooms.draw");

    // `from` joins and holds the same key: the bare key is ambiguous; the exact opening binds A.
    await h.offer(["a", from]);
    await h.feed(from, true, 1);
    await settled(
      h,
      ["revit-a", sessionOf[from]].sort(),
      ["revit-a", sessionOf[from]].sort(),
      true,
    );
    draw = await h.stage();
    refusedQuiet(
      await act(h, c, "dup-bare-preview", "rooms.draw.preview", draw, keyOnly),
      "target.ambiguous",
    );
    succeededOnA(
      await act(h, c, "dup-exact-preview", "rooms.draw.preview", draw, exactA),
      PREVIEW_NATIVE,
    );

    // The swap: the fleet has removed `from` and not yet registered `to`.
    const swap = await h.hold(from);
    await h.offer(["a", to]);
    await swap.entered();
    const mid = await h.roster();
    evidence({
      case: c,
      stage: "mid-swap-roster",
      sessions: mid.sessions.map((s) => s.sessionId),
      complete: mid.complete,
      discoveryIncomplete: mid.discoveryIncomplete ?? false,
    });
    draw = await h.stage();
    const preview = await act(h, c, "mid-swap-bare-preview", "rooms.draw.preview", draw, keyOnly);
    const drawn = await act(h, c, "mid-swap-bare-draw", "rooms.draw", draw, keyOnly);
    // Exact selection is untouched by the swap: naming A's opening still reaches A.
    const exact = await act(h, c, "mid-swap-exact-preview", "rooms.draw.preview", draw, exactA);
    await swap.release();

    // `to` registers and reports the same key: ambiguous, never A by default.
    await h.feed(to, true, 1);
    await settled(h, ["revit-a", sessionOf[to]].sort(), ["revit-a", sessionOf[to]].sort(), true);
    draw = await h.stage();
    const dup = await act(h, c, "after-swap-dup-bare-preview", "rooms.draw.preview", draw, keyOnly);

    // Recovery: `to` closes the document; once settled, the bare key binds A again.
    await h.feed(to, false, 2);
    await settled(h, ["revit-a", sessionOf[to]].sort(), ["revit-a"], true);
    draw = await h.stage();
    const recPreview = await act(
      h,
      c,
      "recovered-bare-preview",
      "rooms.draw.preview",
      draw,
      keyOnly,
    );
    const recDraw = await act(h, c, "recovered-bare-draw", "rooms.draw", draw, keyOnly);

    // The mid-swap assertions come first, so a regression fails here.
    expect(mid.complete, "mid-swap roster claims completeness").toBe(false);
    refusedQuiet(preview, "document-inventory-incomplete");
    refusedQuiet(drawn, "document-inventory-incomplete");
    // SCT-73: the refusal names an incomplete document list, never a process read failure.
    expect(preview.error).toBe(
      "The host's list of open Revit documents is not complete yet, so another session may hold this document. Retry after the list completes or specify a session.",
    );
    succeededOnA(exact, PREVIEW_NATIVE);
    refusedQuiet(dup, "target.ambiguous");
    succeededOnA(recPreview, PREVIEW_NATIVE);
    succeededOnA(recDraw, "rooms.draw");
    expect(h.sent.filter((d) => d.session !== "revit-a")).toEqual([]);
    expect(h.files()).toEqual([]);
  } finally {
    await h.close();
  }
}

test("SCT-71 a different session replaces the key's other holder: no bare-key bind mid-swap", () =>
  replacement("swap-id", "c", "b1"));

test("SCT-71 a new incarnation replaces the same session id: no bare-key bind mid-swap", () =>
  replacement("swap-incarnation", "b1", "b2"));
