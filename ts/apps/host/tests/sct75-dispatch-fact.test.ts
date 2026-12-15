/**
 * SCT-75: `notDispatched` on a refusal is a proof that Revit never ran the call; clients clear their
 * outbox and treat the call as unsent on it. A real host over real HTTP `/call` and `/pe/do`, real
 * SQLite, real fleet intake; Revit is replaced only at the transport, where a bridge-frame peer
 * answers each `POST /op/run` with the verdict a case installs and records every dispatch.
 * Each case asserts the HTTP status, whether the body/header claims never-sent, and whether the
 * transport saw a dispatch, so a claim of never-sent is checked against the wire itself.
 */
import { NodeHttpServer } from "@effect/platform-node";
import { documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { BridgeWireCodes } from "@pe/host-contracts/pe-revit-contract";
import {
  Refused,
  RevitFleet,
  RevitTransport,
  type RevitRoster,
  type RevitSessionRef,
} from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { dispatchRead, ReadTrace } from "../../../packages/host-core/src/fleet/revit-read.ts";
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

const evidence = (line: object) => {
  const text = JSON.stringify(line);
  console.log("sct75.control", text);
  if (process.env.SCT75_EVIDENCE) appendFileSync(process.env.SCT75_EVIDENCE, text + "\n");
};
const KEY: DocumentKey = documentKeySchema.parse("sct75-model");
const READ = "revit.detail.element-digest-diff";
const encoder = new TextEncoder();
const fenceOf = (t: string) => ({ incarnationId: `inc-${t}`, openId: `open-${t}`, keyEpoch: 1 });
const ref = (t: string, pid: number): RevitSessionRef => ({
  sessionId: `revit-${t}`,
  process: { id: pid, startUtcUnixMs: 1_700_000_000_000 + pid, instanceId: t },
  year: 2026,
  sdkSessionId: `sdk-${t}`,
  buildStamp: "sct75",
  selector: { lane: "dev", serviceName: `sct75-${t}`, sourceRoot: null, installedRoot: null },
});
const snapshot = (t: string) =>
  JSON.stringify({
    event: "snapshot",
    incarnationId: fenceOf(t).incarnationId,
    seq: 1,
    documents: [
      {
        openId: fenceOf(t).openId,
        key: KEY,
        fence: fenceOf(t),
        title: "Model.rvt",
        path: `C:/models/${t}/Model.rvt`,
        isActive: true,
        isFamilyDocument: false,
        changeRevision: 1,
        projectHome: null,
      },
    ],
  });

type Wire = { requestId: string; key: string; target: unknown };
/** What the peer answers one `POST /op/run`: an HTTP status and a bridge op frame. */
type Reply = (sent: Wire) => { status: number; frame: object };

async function boot() {
  const root = mkdtempSync(join(tmpdir(), "pe-sct75-"));
  const stateDir = join(root, "state");
  const userHome = join(root, "user-home");
  const firmHome = join(root, "shared-drive", "Software", "Pe.Tools");
  for (const dir of [stateDir, userHome, firmHome]) mkdirSync(dir, { recursive: true });
  const previous = [process.env.PE_TOOLS_PRODUCT_HOME, process.env.PE_TOOLS_SHARED_ROOT];
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;

  const sent: Array<Wire & { session: string }> = [];
  let reply: Reply = (w) => ({ status: 200, frame: { ...w, verdict: "ok", result: null } });
  const rosters = await settle(Queue.unbounded<RevitRoster>());
  const feeds = new Map<string, Queue.Queue<string>>();
  for (const t of ["a", "c"]) feeds.set(`revit-${t}`, await settle(Queue.unbounded<string>()));
  // A holds the document; C is connected but never reports its documents, so the fleet's
  // document list stays incomplete and a bare key cannot be admitted.
  await settle(
    Queue.offer(rosters, { sessions: [ref("a", 7501), ref("c", 7503)], complete: true }),
  );
  await settle(Queue.offer(feeds.get("revit-a")!, snapshot("a")));
  const transport = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.fromQueue(rosters),
      events: (sessionId) => Stream.fromQueue(feeds.get(sessionId)!),
      exchange: (session, request) =>
        Effect.sync(() => {
          const { key, requestId, target } = JSON.parse(request.body ?? "{}");
          if (request.method !== "POST" || request.path !== "/op/run")
            return { status: 404, body: encoder.encode("{}") };
          sent.push({ session, key, requestId, target });
          const { status, frame } = reply({ requestId, key, target });
          return { status, body: encoder.encode(JSON.stringify(frame)) };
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
        shutdownToken: "sct75",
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
  await expect
    .poll(async () => (await roster()).documents.some((d) => d.sessionId === "revit-a"))
    .toBe(true);
  const token = mintContext({ kind: "human", via: "cli" });
  const auth = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) };
  return {
    ctx,
    fleet,
    sent,
    roster,
    auth,
    base: `http://127.0.0.1:${port}`,
    answer: (next: Reply) => {
      reply = next;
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
  };
}
type H = Awaited<ReturnType<typeof boot>>;

type Selector = { session?: string; fence?: object };
const exactA: Selector = { session: "revit-a", fence: fenceOf("a") };
const request = { before: { path: "before.json.gz" }, after: { path: "after.json.gz" } };

/** One `POST /call` of the native read: status, the never-sent claim, and what reached the wire. */
async function call(h: H, c: string, select: Selector) {
  const from = h.sent.length;
  const res = await fetch(`${h.base}/call`, {
    method: "POST",
    headers: {
      ...h.auth,
      "x-pe-document-key": encodeURIComponent(KEY),
      ...(select.session && { "x-pe-bridge-session-id": select.session }),
      ...(select.fence && {
        [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(JSON.stringify(select.fence)),
      }),
    },
    body: JSON.stringify({ key: READ, request }),
  });
  // The door's refusal body, as every client reads it: `normalizePeError`'s `error.details`.
  const body = (await res.json()) as {
    error: { code: string; details: { refusal?: { code?: string }; notDispatched?: unknown } };
  };
  const out = {
    door: "/call",
    status: res.status,
    code: body.error.details.refusal?.code,
    notDispatched: body.error.details.notDispatched === true,
    dispatched: h.sent.length - from,
  };
  evidence({ case: c, ...out, body });
  return out;
}

/** The same read through `POST /pe/do` (capabilities.act): the CLI/MCP outbox reads its header. */
async function act(h: H, c: string, select: Selector) {
  const from = h.sent.length;
  const res = await fetch(`${h.base}/pe/do`, {
    method: "POST",
    headers: h.auth,
    body: JSON.stringify({
      key: `op:${READ}`,
      target: { kind: "document", key: KEY, ...select },
      input: request,
    }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  const out = {
    door: "/pe/do",
    status: res.status,
    code: body.code,
    notDispatched: res.headers.get("x-pe-not-dispatched") === "1",
    dispatched: h.sent.length - from,
  };
  evidence({ case: c, ...out, body });
  return out;
}

const frame =
  (verdict: string, extra: object = {}): Reply =>
  (w) => ({ status: 200, frame: { requestId: w.requestId, key: w.key, verdict, ...extra } });

/** Ran in Revit (or may have): never claims it was not sent. Soft, so one run records every case. */
const attempted = (out: { notDispatched: boolean; dispatched: number }) => {
  expect(out.dispatched).toBe(1);
  expect.soft(out.notDispatched, JSON.stringify(out)).toBe(false);
};
/** Provably never ran: claims not-sent, and nothing reached the transport as a run. */
const unsent = (out: { notDispatched: boolean; dispatched: number }, wire: number) => {
  expect(out.dispatched).toBe(wire);
  expect.soft(out.notDispatched, JSON.stringify(out)).toBe(true);
};

test("SCT-75 a refusal claims never-sent only when the call provably never ran", async () => {
  const h = await boot();
  try {
    // Attempted: Revit ran the read and threw (the J4 digest-diff shape).
    h.answer(frame("failed", { detail: "Sync s1 has no digest (skipped-zero-change)." }));
    const failed = await call(h, "failed-after-dispatch", exactA);
    expect([failed.status, failed.code]).toEqual([502, "native.failed"]);
    attempted(failed);
    const failedDo = await act(h, "failed-after-dispatch", exactA);
    expect([failedDo.status, failedDo.code]).toEqual([200, "native.failed"]);
    attempted(failedDo);

    // Attempted: Revit stopped it at a checkpoint after it started.
    h.answer(frame("cancelled"));
    const cancelled = await call(h, "cancelled-after-dispatch", exactA);
    expect([cancelled.status, cancelled.code]).toEqual([499, "native.cancelled"]);
    attempted(cancelled);

    // Unknown: Revit cannot say whether the attempt ran.
    h.answer(frame("refused", { code: BridgeWireCodes.AttemptOutcomeUnknown }));
    const unknown = await call(h, "unknown", exactA);
    expect([unknown.status, unknown.code]).toEqual([503, "native.unknown"]);
    attempted(unknown);

    // Attempted: the read ran but reports another opening than the one named.
    h.answer((w) => ({
      status: 200,
      frame: { ...frame("ok", { result: {} })(w).frame, ranOn: { key: KEY, fence: fenceOf("x") } },
    }));
    const staleAfter = await call(h, "stale-fence-after-dispatch", exactA);
    expect([staleAfter.status, staleAfter.code]).toEqual([409, "stale-fence"]);
    attempted(staleAfter);

    // Never sent: Revit refused it before dispatch.
    h.answer(frame("refused", { code: "op.refused-before-dispatch" }));
    const refusedWire = await call(h, "refused-before-dispatch", exactA);
    expect([refusedWire.status, refusedWire.code]).toEqual([409, "native.refused"]);
    unsent(refusedWire, 1);
    const refusedDo = await act(h, "refused-before-dispatch", exactA);
    expect([refusedDo.status, refusedDo.code]).toEqual([200, "native.refused"]);
    unsent(refusedDo, 1);

    // Never sent: cancelled while still queued in Revit.
    h.answer(frame("cancelled", { code: BridgeWireCodes.CancelledBeforeDispatch }));
    const cancelledBefore = await call(h, "cancelled-before-dispatch", exactA);
    expect([cancelledBefore.status, cancelledBefore.code]).toEqual([409, "native.refused"]);
    unsent(cancelledBefore, 1);

    // Never sent: the host refuses before any dispatch.
    const r = await h.roster();
    expect(r.complete).toBe(false);
    const preflight = await call(h, "preflight-inventory-incomplete", {});
    expect([preflight.status, preflight.code]).toEqual([409, "document-inventory-incomplete"]);
    unsent(preflight, 0);
    const staleBefore = await call(h, "stale-fence-before-dispatch", {
      session: "revit-a",
      fence: { ...fenceOf("a"), openId: "reopened" },
    });
    expect([staleBefore.status, staleBefore.code]).toEqual([409, "stale-fence"]);
    unsent(staleBefore, 0);

    // The private currency probe's unbound-key refusal never reaches a door (read reuse treats it
    // as "no probe"), so it is proven at the read dispatcher over the same fleet and peer.
    h.answer(frame("refused", { code: BridgeWireCodes.UnknownKey }));
    const from = h.sent.length;
    const probe = await settle(
      Effect.flip(
        dispatchRead(
          h.fleet,
          { documentKey: KEY, bridgeSessionId: "revit-a", documentFence: fenceOf("a") },
          "revit.detail.space-status",
          {},
          null,
          { caller: "human" },
        ),
      ).pipe(Effect.provideService(ReadTrace, "sct75-probe")),
    );
    evidence({ case: "probe-unavailable", problem: probe.problem, dispatched: probe.dispatched });
    expect(probe).toBeInstanceOf(Refused);
    expect([probe.problem, probe.dispatched]).toEqual(["native.probe-unavailable", "no"]);
    expect(h.sent.length - from).toBe(1);
  } finally {
    await h.close();
  }
});
