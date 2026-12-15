/**
 * SCT-75: `notDispatched` on a refusal is a proof that Revit never ran the call; clients clear their
 * outbox and treat the call as unsent on it. A real host over real HTTP `/call` and `/pe/do`, real
 * SQLite, real fleet intake; Revit is replaced only at the transport, where a bridge-frame peer
 * answers each `POST /op/run` with the verdict a case installs and records every dispatch.
 * Each case asserts the HTTP status, whether the body/header claims never-sent, and whether the
 * transport saw a dispatch, so a claim of never-sent is checked against the wire itself.
 */
import { NodeHttpServer } from "@effect/platform-node";
import {
  ADMISSION_RESEND_HEADER,
  canonicalRouteInput,
  documentKeySchema,
  type ActionAdmission,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  hostProcessIdentity,
} from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import {
  type ServiceHostHandle,
  serviceCredentials,
} from "@pe/host-contracts/node/service-credentials";
import { productRoot, stateTree } from "@pe/host-contracts/node/service-identity";
import { BridgeWireCodes } from "@pe/host-contracts/pe-revit-contract";
import {
  Refused,
  RevitFleet,
  RevitTransport,
  type RevitRoster,
  type RevitSessionRef,
} from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { PeaCliCommands } from "@pe/mcps";
import { submitAction } from "@pe/product-catalog/client/actions";
import { claimDoOutbox, readOutbox, writeOutbox } from "@pe/runtime/context";
import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer, request as forward, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
const snapshot = (t: string, openId = fenceOf(t).openId, seq = 1) =>
  JSON.stringify({
    event: "snapshot",
    incarnationId: fenceOf(t).incarnationId,
    seq,
    documents: [
      {
        openId,
        key: KEY,
        fence: { ...fenceOf(t), openId },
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
type Answer = { status: number; frame: object };
type Reply = (sent: Wire) => Answer | Promise<Answer>;

async function boot() {
  const root = mkdtempSync(join(tmpdir(), "pe-sct75-"));
  const stateDir = join(root, "state");
  const userHome = join(root, "user-home");
  const firmHome = join(root, "shared-drive", "Software", "Pe.Tools");
  for (const dir of [stateDir, userHome, firmHome]) mkdirSync(dir, { recursive: true });
  // The action client's Node outbox lives under the runtime root, owned by the terminal context.
  const ENV = [
    "PE_TOOLS_PRODUCT_HOME",
    "PE_TOOLS_SHARED_ROOT",
    "PE_HOST_RUNTIME_ROOT",
    HOST_CONTEXT_VARIABLE,
  ] as const;
  const previous = ENV.map((name) => process.env[name]);
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;
  process.env.PE_HOST_RUNTIME_ROOT = stateDir;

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
        Effect.promise(async () => {
          const { key, requestId, target } = JSON.parse(request.body ?? "{}");
          if (request.method !== "POST" || request.path !== "/op/run")
            return { status: 404, body: encoder.encode("{}") };
          sent.push({ session, key, requestId, target });
          const { status, frame } = await reply({ requestId, key, target });
          return { status, body: encoder.encode(JSON.stringify(frame)) };
        }),
    }),
  );

  const owner = resolveDesktopHostConfig();
  const config = {
    ...owner,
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
  // A real service receipt, as a running host leaves one: the CLI trusts only this address.
  const claimed = await serviceCredentials.claimServiceHost(productRoot(owner), {
    name: config.serviceName,
    port,
    version: "0.0.0-test",
    lane: config.lane,
    sourceRoot: config.sourceRoot ?? undefined,
    executablePath: process.execPath,
    shutdown: hostProcessIdentity.shutdownPath,
    health: hostProcessIdentity.healthPath,
    policy: { evicts: [] },
  });
  if (!claimed.claimed) throw new Error("the test host could not claim its service receipt");
  Deferred.doneUnsafe(handle, Effect.succeed(claimed.handle));

  const fleet = Context.get(ctx, RevitFleet);
  const roster = () => settle(fleet.roster);
  await expect
    .poll(async () => (await roster()).documents.some((d) => d.sessionId === "revit-a"))
    .toBe(true);
  const token = mintContext({ kind: "human", via: "cli" });
  process.env[HOST_CONTEXT_VARIABLE] = reveal(token);
  const auth = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) };
  return {
    ctx,
    dbPath,
    stateDir,
    fleet,
    sent,
    roster,
    auth,
    base: `http://127.0.0.1:${port}`,
    answer: (next: Reply) => {
      reply = next;
    },
    /** A's document closes and reopens under a new opening; resolves once the fleet sees it. */
    reopen: async (openId: string, seq: number) => {
      await settle(Queue.offer(feeds.get("revit-a")!, snapshot("a", openId, seq)));
      await expect
        .poll(async () => (await roster()).documents.find((d) => d.sessionId === "revit-a"))
        .toMatchObject({ act: { fence: { openId } } });
    },
    close: async () => {
      retireContext(token);
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await settle(Scope.close(scope, Effect.exit(Effect.void) as never));
      await claimed.handle.release();
      ENV.forEach((name, i) => {
        if (previous[i] === undefined) delete process.env[name];
        else process.env[name] = previous[i];
      });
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
async function call(h: H, c: string, select: Selector, key = READ, input: object = request) {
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
    body: JSON.stringify({ key, request: input }),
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
async function act(h: H, c: string, select: Selector, key = READ, input: object = request) {
  const from = h.sent.length;
  const res = await fetch(`${h.base}/pe/do`, {
    method: "POST",
    headers: h.auth,
    body: JSON.stringify({
      key: `op:${key}`,
      target: { kind: "document", key: KEY, ...select },
      input,
    }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  const out = {
    door: "/pe/do",
    status: res.status,
    code: body.code,
    // The CLI/MCP outbox reads the header or the body (`scripting.ts` parseDoResponse): both count.
    header: res.headers.get("x-pe-not-dispatched") === "1",
    bodyFlag: body.notDispatched === true,
    notDispatched: res.headers.get("x-pe-not-dispatched") === "1" || body.notDispatched === true,
    dispatched: h.sent.length - from,
  };
  evidence({ case: c, ...out, body });
  return out;
}

const frame =
  (verdict: string, extra: object = {}) =>
  (w: Wire): Answer => ({
    status: 200,
    frame: { requestId: w.requestId, key: w.key, verdict, ...extra },
  });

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

/**
 * A real HTTP hop between the action client and the host. While `drop` holds, the host receives
 * and answers every request, but the proxy closes the client's socket before the answer arrives:
 * a lost acknowledgment. Each exchange is recorded with the host's answer.
 */
async function lossyProxy(target: string) {
  const seen: Array<{
    method: string;
    path: string;
    resend?: string;
    status: number;
    body: string;
    dropped: boolean;
  }> = [];
  const state = { drop: false };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const drop = state.drop;
      const up = new URL(req.url ?? "/", target);
      const headers: IncomingHttpHeaders = { ...req.headers, host: up.host };
      const out = forward(up, { method: req.method, headers }, (answer) => {
        const parts: Buffer[] = [];
        answer.on("data", (c: Buffer) => parts.push(c));
        answer.on("end", () => {
          const body = Buffer.concat(parts).toString("utf8");
          const resend = req.headers[ADMISSION_RESEND_HEADER];
          seen.push({
            method: req.method ?? "",
            path: up.pathname,
            ...(typeof resend === "string" && { resend }),
            status: answer.statusCode ?? 0,
            body,
            dropped: drop,
          });
          if (drop) return req.socket.destroy();
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          res.end(body);
        });
      });
      out.end(Buffer.concat(chunks));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    seen,
    state,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/** A write the journal admits and sends to Revit as one `scripting.execute` dispatch. */
const scriptAdmission = (id: string, text = "sct75"): ActionAdmission => ({
  id,
  key: "scripting.execute",
  target: { kind: "document", key: KEY, fence: fenceOf("a"), session: "revit-a" },
  input: { scriptContent: `WriteLine("${text}");`, permissionMode: "WriteTransaction" },
});
const scriptRan: Reply = (w) => ({
  status: 200,
  frame: {
    requestId: w.requestId,
    key: w.key,
    verdict: "ok",
    ranOn: w.target,
    touched: { kind: "wrote", created: [], modified: [42], deleted: [] },
    result: { status: "Succeeded", output: `ran:${w.requestId}`, diagnostics: [] },
  },
});

test("SCT-75 a lost acknowledgment keeps the pending id: an ambiguous resend refusal is never proof the write never ran", async () => {
  const h = await boot();
  const proxy = await lossyProxy(h.base);
  try {
    h.answer(scriptRan);
    const writes = () => h.sent.filter((s) => s.key === "scripting.execute").length;
    // `submitAction`'s own slot for a one-off admission: the persisted pre-ack outbox record.
    const slotOf = (id: string) => `pe-action:${proxy.base}:${id}:${canonicalRouteInput(null)}`;
    const discardJournal = () => {
      // What a journal restore leaves: the rows are gone and the fence records when. The host reads
      // `discarded_at` through its live fence (AuthorityDb.fence) on every admission.
      const db = new DatabaseSync(h.dbPath);
      try {
        db.prepare("DELETE FROM command").run();
        db.prepare("DELETE FROM op_attempt").run();
        db.prepare(
          "INSERT OR REPLACE INTO kv (ns, key, value) VALUES ('meta', 'discarded_at', ?)",
        ).run(new Date().toISOString());
      } finally {
        db.close();
      }
    };
    const thrown = (run: Promise<unknown>) =>
      run.then(
        (value) => ({
          value,
          error: undefined as
            | (Error & { notDispatched?: boolean; refusal?: { code: string } })
            | undefined,
        }),
        (error: Error & { notDispatched?: boolean; refusal?: { code: string } }) => ({
          value: undefined,
          error,
        }),
      );

    // ── Prior attempt: admitted, sent to Revit once, acknowledgment lost. ──
    const id = randomUUID();
    const admission = scriptAdmission(id);
    proxy.state.drop = true;
    const first = await submitAction(admission, proxy.base, 1_500);
    proxy.state.drop = false;
    const prior = {
      result: first,
      hostAnswered: proxy.seen
        .filter((x) => x.method === "POST" && x.path === "/actions")
        .map((x) => x.status),
      revitWrites: writes(),
      pending: readOutbox(slotOf(id)),
    };
    evidence({ case: "lost-ack/prior-attempt", ...prior });
    expect(first.state).toBe("detached");
    expect(prior.hostAnswered[0]).toBe(202);
    expect(prior.revitWrites).toBe(1);
    expect(prior.pending?.id).toBe(id);
    const sentAt = prior.pending?.sentAt;
    expect(sentAt).toBeTruthy();

    // ── The journal loses the row. The current attempt is a resend the host cannot verify. ──
    discardJournal();
    for (const attempt of ["resend-1", "resend-2"]) {
      const from = proxy.seen.length;
      const { error } = await thrown(submitAction(admission, proxy.base, 5_000));
      const wire = proxy.seen.slice(from).find((x) => x.method === "POST" && x.path === "/actions");
      const details = (
        JSON.parse(wire?.body ?? "{}") as { error?: { details?: Record<string, unknown> } }
      ).error?.details;
      const current = {
        status: wire?.status,
        code: (details?.refusal as { code?: string } | undefined)?.code,
        thrown: error?.message,
        resendHeader: wire?.resend,
        bodyNotDispatched: details?.notDispatched === true,
        errorNotDispatched: error?.notDispatched === true,
        pending: readOutbox(slotOf(id)),
        revitWrites: writes(),
      };
      evidence({ case: `lost-ack/${attempt}`, ...current, body: details });
      expect([current.status, current.code]).toEqual([409, "journal.discarded"]);
      expect(current.resendHeader).toBe(sentAt);
      expect
        .soft(current.bodyNotDispatched, "journal.discarded body claims never-sent")
        .toBe(false);
      expect
        .soft(current.errorNotDispatched, "client error claims never-sent (runOp: refused)")
        .toBe(false);
      expect.soft(current.pending, "pending id dropped from the outbox").toEqual(prior.pending);
      // No duplicate effect: the resend reached the host, and Revit saw nothing new.
      expect(current.revitWrites).toBe(1);
    }

    // ── A resend whose current attempt is refused before dispatch still proves nothing about the
    // earlier send: here both were refused, but the client cannot know, so the id stays. ──
    // The discard is set long past (beyond the journal's resend clock-skew allowance), so this
    // resend's own stale target decides it rather than the discard (SCT-75 R4).
    const db = new DatabaseSync(h.dbPath);
    db.prepare("UPDATE kv SET value = ? WHERE ns = 'meta' AND key = 'discarded_at'").run(
      new Date(Date.now() - 10 * 60_000).toISOString(),
    );
    db.close();
    const staleId = randomUUID();
    const stale = {
      ...scriptAdmission(staleId),
      target: { ...admission.target, fence: { ...fenceOf("a"), openId: "reopened" } },
    } as ActionAdmission;
    proxy.state.drop = true;
    await thrown(submitAction(stale, proxy.base, 800));
    proxy.state.drop = false;
    const from = proxy.seen.length;
    const { error: staleResend } = await thrown(submitAction(stale, proxy.base, 5_000));
    const staleWire = proxy.seen
      .slice(from)
      .find((x) => x.method === "POST" && x.path === "/actions");
    const staleOut = {
      status: staleWire?.status,
      resendHeader: staleWire?.resend,
      bodyNotDispatched: staleWire?.body.includes('"notDispatched":true'),
      errorNotDispatched: staleResend?.notDispatched === true,
      pending: readOutbox(slotOf(staleId))?.id,
      revitWrites: writes(),
    };
    evidence({ case: "lost-ack/resend-refused-before-dispatch", ...staleOut });
    // The current attempt itself is a genuine pre-dispatch refusal, and its body says so.
    expect([staleOut.status, staleOut.bodyNotDispatched]).toEqual([409, true]);
    expect(staleOut.resendHeader).toBeTruthy();
    expect(staleOut.revitWrites).toBe(1);
    expect
      .soft(staleOut.errorNotDispatched, "resend refusal used as proof for the earlier send")
      .toBe(false);
    expect.soft(staleOut.pending, "pending id dropped on a resend's refusal").toBe(staleId);

    // ── Positive control: a first send refused before dispatch is proven unsent and forgotten. ──
    const freshId = randomUUID();
    const fresh = { ...stale, id: freshId } as ActionAdmission;
    const { error: freshRefused } = await thrown(submitAction(fresh, proxy.base, 5_000));
    const freshOut = {
      errorNotDispatched: freshRefused?.notDispatched === true,
      pending: readOutbox(slotOf(freshId)),
      revitWrites: writes(),
    };
    evidence({ case: "first-send-refused-before-dispatch", ...freshOut });
    expect(freshOut.errorNotDispatched).toBe(true);
    expect(freshOut.pending).toBeUndefined();
    expect(freshOut.revitWrites).toBe(1);
  } finally {
    await proxy.close();
    await h.close();
  }
});

/** One raw `POST /actions`: status, refusal code, and the never-sent claim in the wire body. */
async function admit(
  h: H,
  c: string,
  admission: ActionAdmission,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${h.base}/actions`, {
    method: "POST",
    headers: { ...h.auth, ...headers },
    body: JSON.stringify(admission),
  });
  const body = (await res.json()) as {
    error?: { code?: string; details?: Record<string, unknown> };
  };
  const out = {
    door: "/actions",
    status: res.status,
    code: body.error?.code,
    notDispatched: body.error?.details?.notDispatched === true,
  };
  evidence({ case: c, ...out });
  return out;
}

test("SCT-75 /actions claims never-sent only for refusals that prove it", async () => {
  const h = await boot();
  try {
    h.answer(scriptRan);
    const writes = () => h.sent.filter((s) => s.key === "scripting.execute").length;

    // Ambiguous: the host cannot say whether an earlier send ran.
    const ahead = new Date(Date.now() + 3_600_000).toISOString();
    const future = await admit(h, "journal.future-send", scriptAdmission(randomUUID()), {
      [ADMISSION_RESEND_HEADER]: ahead,
    });
    expect([future.status, future.code]).toEqual([409, "journal.future-send"]);
    expect.soft(future.notDispatched, "future-send").toBe(false);

    const used = randomUUID();
    const ran = await admit(h, "admitted", scriptAdmission(used, "first"));
    expect(ran.status).toBe(202);
    await expect.poll(writes).toBe(1);
    const reused = await admit(h, "action.id-reused", scriptAdmission(used, "second"));
    expect([reused.status, reused.code]).toEqual([409, "action.id-reused"]);
    expect.soft(reused.notDispatched, "id-reused").toBe(false);

    const other = mintContext({ kind: "human", via: "local" });
    try {
      const res = await fetch(`${h.base}/actions`, {
        method: "POST",
        headers: { ...h.auth, [HOST_CONTEXT_HEADER]: reveal(other) },
        body: JSON.stringify(scriptAdmission(used, "first")),
      });
      const body = (await res.json()) as {
        error?: { code?: string; details?: Record<string, unknown> };
      };
      const foreign = {
        status: res.status,
        code: body.error?.code,
        notDispatched: body.error?.details?.notDispatched === true,
      };
      evidence({ case: "context.foreign-caller", ...foreign });
      expect([foreign.status, foreign.code]).toEqual([403, "context.foreign-caller"]);
      expect.soft(foreign.notDispatched, "foreign-caller").toBe(false);
    } finally {
      retireContext(other);
    }

    // Positive controls: refused before any row or dispatch.
    const stale = await admit(h, "stale-target-before-dispatch", {
      ...scriptAdmission(randomUUID()),
      target: {
        kind: "document",
        key: KEY,
        session: "revit-a",
        fence: { ...fenceOf("a"), openId: "reopened" },
      },
    } as ActionAdmission);
    expect(stale.status).toBe(409);
    expect(stale.notDispatched, JSON.stringify(stale)).toBe(true);
    const cancel = await fetch(`${h.base}/actions/cancel`, {
      method: "POST",
      headers: h.auth,
      body: JSON.stringify({ id: randomUUID() }),
    });
    const cancelBody = (await cancel.json()) as {
      error?: { code?: string; details?: Record<string, unknown> };
    };
    evidence({
      case: "action.unknown",
      status: cancel.status,
      code: cancelBody.error?.code,
      notDispatched: cancelBody.error?.details?.notDispatched,
    });
    expect([cancel.status, cancelBody.error?.code]).toEqual([404, "action.unknown"]);
    expect(cancelBody.error?.details?.notDispatched).toBe(true);
    expect(writes()).toBe(1);

    // Ambiguous: storage failed, so the host cannot read whether the id was admitted. Last, since
    // it takes the journal table away for the length of one admission.
    const db = new DatabaseSync(h.dbPath);
    try {
      db.exec("ALTER TABLE command RENAME TO command_sct75");
      const storage = await admit(h, "journal.storage", scriptAdmission(randomUUID()));
      expect([storage.status, storage.code]).toEqual([503, "journal.storage"]);
      expect.soft(storage.notDispatched, "journal.storage").toBe(false);
    } finally {
      db.exec("ALTER TABLE command_sct75 RENAME TO command");
      db.close();
    }
    expect(writes()).toBe(1);
  } finally {
    await h.close();
  }
});

test("SCT-75 a consented ReadOnly script on /call claims never-sent only when its receipt proves it", async () => {
  const h = await boot();
  try {
    const script = { source: "Console.WriteLine(42);", permissionMode: "ReadOnly" };
    const run = async (c: string, answer: Reply) => {
      h.answer(answer);
      const out = await call(h, c, exactA, "scripting.execute", script);
      expect([out.status, out.code], JSON.stringify(out)).toEqual([409, "script.failed"]);
      return out;
    };
    // Ran in Revit (or may have): the script failed, was cancelled, or nobody knows.
    attempted(await run("script-failed-after-dispatch", frame("failed", { detail: "CS1002" })));
    attempted(await run("script-cancelled-after-dispatch", frame("cancelled")));
    attempted(
      await run(
        "script-unknown",
        frame("refused", { code: BridgeWireCodes.AttemptOutcomeUnknown }),
      ),
    );
    // Never ran: Revit refused it before dispatch, and the receipt says so.
    unsent(
      await run(
        "script-refused-before-dispatch",
        frame("refused", { code: "op.refused-before-dispatch" }),
      ),
      1,
    );
  } finally {
    await h.close();
  }
});

test("SCT-75 a refusal that names no dispatch fact claims nothing", async () => {
  const h = await boot();
  try {
    // Revit answers the schedule read; the product then refuses its answer. Nothing marked this
    // refusal, and it came after a dispatch: it must not pass as never-sent.
    h.answer(frame("ok", { result: { documentTitle: "Model", entries: [] } }));
    const decoded = await act(
      h,
      "schedule-decode-after-dispatch",
      exactA,
      "schedule.grid.snapshot",
      {
        scheduleName: "Door Schedule",
      },
    );
    expect(decoded.code).toBe("domain.refused");
    attempted(decoded);
    // A marked pre-dispatch refusal on the same door still claims it.
    const closed = await act(h, "target-closed-before-dispatch", {
      session: "revit-a",
      fence: { ...fenceOf("a"), openId: "reopened" },
    });
    expect(closed.dispatched).toBe(0);
    expect(closed.notDispatched, JSON.stringify(closed)).toBe(true);
  } finally {
    await h.close();
  }
});

test("SCT-75 a read retried after its own dispatch never claims the retry's refusal", async () => {
  const h = await boot();
  try {
    const at = (openId: string): Selector => ({
      session: "revit-a",
      fence: { ...fenceOf("a"), openId },
    });
    // The reuse-backed reads: `/call` serves the space sweep, `/pe/do` the schedule grid.
    const doors = [
      { door: call, key: "revit.detail.space-sweep", input: {} },
      { door: act, key: "schedule.grid.snapshot", input: { scheduleName: "Door Schedule" } },
    ];
    // First attempt, refused before any send: still claims never-sent on both doors.
    for (const { door, key, input } of doors)
      unsent(await door(h, "reuse-first-attempt-stale", at("gone"), key, input), 0);
    // Revit runs the read, and the document reopens before the answer lands. The reuse loop
    // retries; the retry's roster refusal is pre-send for itself, but this request already ran.
    let opening = fenceOf("a").openId;
    for (const [i, { door, key, input }] of doors.entries()) {
      const next = `reopened-${i}`;
      h.answer(async (w) => {
        await h.reopen(next, i + 2);
        return frame("ok", { result: { documentTitle: "Model", entries: [] } })(w);
      });
      const out = await door(h, "reuse-retry-after-dispatch", at(opening), key, input);
      expect(out.code).toBe("stale-fence");
      attempted(out);
      opening = next;
    }
  } finally {
    await h.close();
  }
});

/** The CLI's do-outbox records actually on disk under the host's runtime root, by action id. */
const doOutboxOnDisk = (h: H): string[] =>
  readdirSync(h.stateDir, { recursive: true, encoding: "utf8" })
    .filter((f) => /(^|[\\/])do-outbox[\\/][^\\/]+\.json$/.test(f))
    .map(
      (f) =>
        (JSON.parse(readFileSync(join(h.stateDir, f), "utf8")) as { actionId: string }).actionId,
    );

/** The real `pea host call` entry (cliDo underneath), as a person runs it. */
const peaHostCall = (h: H, values: Record<string, unknown>) =>
  new PeaCliCommands({ hostBaseUrl: h.base, timeoutMs: 5_000 })
    .hostCommand()
    .subCommands.call.run({
      values: { host: h.base, ...values },
      explicit: {},
      positionals: [],
      commandPath: ["host", "call"],
    } as never)
    .then(
      () => undefined,
      (error: Error) => error,
    );

test("SCT-75 R4 a same-id resend after a journal discard is never admitted twice", async () => {
  const h = await boot();
  const SKEW = 5 * 60_000; // The journal's accepted client-clock skew.
  try {
    h.answer(scriptRan);
    // What a journal restore leaves (as in the lost-ack case): rows gone, `discarded_at` set.
    const discard = (at = new Date()) => {
      const db = new DatabaseSync(h.dbPath);
      try {
        db.prepare("DELETE FROM command").run();
        db.prepare("DELETE FROM op_attempt").run();
        db.prepare(
          "INSERT OR REPLACE INTO kv (ns, key, value) VALUES ('meta', 'discarded_at', ?)",
        ).run(at.toISOString());
        return at.getTime();
      } finally {
        db.close();
      }
    };
    const doBody = (id: string) => ({
      id,
      key: "op:scripting.execute",
      target: { kind: "document", key: KEY, session: "revit-a" },
      input: { scriptContent: 'WriteLine("sct75");', permissionMode: "WriteTransaction" },
    });
    /** One resend on a door, with a controlled first-send time: wire body, header, peer dispatches. */
    const resend = async (door: "/actions" | "/pe/do", c: string, id: string, sentAt: number) => {
      const from = h.sent.length;
      const res = await fetch(`${h.base}${door}`, {
        method: "POST",
        headers: { ...h.auth, [ADMISSION_RESEND_HEADER]: new Date(sentAt).toISOString() },
        body: JSON.stringify(door === "/actions" ? scriptAdmission(id) : doBody(id)),
      });
      const text = await res.text();
      await new Promise((done) => setTimeout(done, 300));
      const out = {
        door,
        status: res.status,
        code: /"(journal\.[a-z-]+)"/.exec(text)?.[1] ?? null,
        admitted: res.status === 202 || /"state":"(running|succeeded)"/.test(text),
        header: res.headers.get("x-pe-not-dispatched") === "1",
        bodyFlag: text.includes('"notDispatched":true'),
        peerDispatches: h.sent.length - from,
      };
      evidence({
        case: c,
        sentAt: new Date(sentAt).toISOString(),
        ...out,
        body: text.slice(0, 400),
      });
      return out;
    };
    const firstSend = async (door: "/actions" | "/pe/do", id: string) => {
      const from = h.sent.length;
      const res = await fetch(`${h.base}${door}`, {
        method: "POST",
        headers: h.auth,
        body: JSON.stringify(door === "/actions" ? scriptAdmission(id) : doBody(id)),
      });
      await res.text();
      await expect.poll(() => h.sent.length - from).toBe(1);
      return Date.now();
    };
    const refusedOnce = (out: Awaited<ReturnType<typeof resend>>) => {
      expect.soft(out.code, JSON.stringify(out)).toBe("journal.discarded");
      expect.soft(out.peerDispatches, JSON.stringify(out)).toBe(0);
      expect.soft(out.header || out.bodyFlag, JSON.stringify(out)).toBe(false);
    };

    for (const door of ["/actions", "/pe/do"] as const) {
      // Ran once, ack lost, journal discarded, then the same id resent with the first-send time a
      // client whose clock ran 2 min / 4 min 59 s ahead stamped. Before the fix: admitted again.
      for (const skew of [120_000, 299_000]) {
        const id = randomUUID();
        const firstAt = await firstSend(door, id);
        discard();
        refusedOnce(await resend(door, `r4${door}/skew-${skew}`, id, firstAt + skew));
      }
      // Boundary: exactly discardedAt + allowance is still ambiguous.
      const eqId = randomUUID();
      await firstSend(door, eqId);
      const discardedAt = discard();
      refusedOnce(await resend(door, `r4${door}/at-discard+allowance`, eqId, discardedAt + SKEW));
      // A first send stamped strictly after discardedAt + allowance, its ack lost before the host
      // saw it: admitted once.
      await new Promise((done) => setTimeout(done, 5));
      const laterId = randomUUID();
      const later = await resend(
        door,
        `r4${door}/after-discard+allowance`,
        laterId,
        discardedAt + SKEW + 1,
      );
      expect.soft(later.admitted, JSON.stringify(later)).toBe(true);
      expect.soft(later.peerDispatches, JSON.stringify(later)).toBe(1);
      // Future limit, with the discard a minute back so only the future check decides.
      discard(new Date(Date.now() - 60_000));
      const inside = await resend(
        door,
        `r4${door}/host+allowance-1s`,
        randomUUID(),
        Date.now() + SKEW - 1_000,
      );
      expect
        .soft([inside.admitted, inside.peerDispatches], JSON.stringify(inside))
        .toEqual([true, 1]);
      const beyond = await resend(
        door,
        `r4${door}/host+allowance+1s`,
        randomUUID(),
        Date.now() + SKEW + 1_000,
      );
      expect
        .soft([beyond.code, beyond.peerDispatches], JSON.stringify(beyond))
        .toEqual(["journal.future-send", 0]);
      // A row that survives still replays, never re-runs.
      const keptId = randomUUID();
      const keptAt = await firstSend(door, keptId);
      const replay = await resend(door, `r4${door}/surviving-row-replay`, keptId, keptAt);
      expect.soft([replay.code, replay.peerDispatches], JSON.stringify(replay)).toEqual([null, 0]);
    }

    // The real clients keep the pending id on that refusal.
    // `submitAction` (/actions): its outbox record carries the skewed first-send time.
    const webId = randomUUID();
    const webFirst = await firstSend("/actions", webId);
    discard();
    const slot = `pe-action:${h.base}:${webId}:${canonicalRouteInput(null)}`;
    writeOutbox(slot, {
      id: webId,
      admission: scriptAdmission(webId),
      sentAt: new Date(webFirst + 120_000).toISOString(),
    });
    const from = h.sent.length;
    const webErr = await submitAction(scriptAdmission(webId), h.base, 5_000).then(
      () => undefined,
      (e: Error & { notDispatched?: boolean }) => e,
    );
    const webOut = {
      threw: webErr?.message ?? null,
      errorNotDispatched: webErr?.notDispatched === true,
      pending: readOutbox(slot)?.id ?? null,
      peerDispatches: h.sent.length - from,
    };
    evidence({ case: "r4/submitAction/skew-120000", ...webOut });
    expect
      .soft(webOut, JSON.stringify(webOut))
      .toMatchObject({ errorNotDispatched: false, pending: webId, peerDispatches: 0 });

    // `pea host call` (/pe/do): its do-outbox record on disk carries the skewed first-send time.
    const cliId = randomUUID();
    const cliFirst = await firstSend("/pe/do", cliId);
    discard();
    claimDoOutbox(h.base, cliId, {
      actionId: cliId,
      firstSentAt: new Date(cliFirst + 120_000).toISOString(),
      request: doBody(cliId) as never,
    });
    const cliFrom = h.sent.length;
    const cliErr = await peaHostCall(h, {
      key: "scripting.execute",
      actionId: cliId,
      documentKey: KEY,
      bridgeSessionId: "revit-a",
    });
    const cliOut = {
      threw: cliErr?.message ?? null,
      onDisk: doOutboxOnDisk(h).includes(cliId),
      peerDispatches: h.sent.length - cliFrom,
    };
    evidence({ case: "r4/pea-host-call/skew-120000", ...cliOut });
    expect.soft(cliOut, JSON.stringify(cliOut)).toMatchObject({ onDisk: true, peerDispatches: 0 });
  } finally {
    await h.close();
  }
});

test("SCT-75 R5 the real CLI drops its on-disk record only for a proven unsent first send", async () => {
  const h = await boot();
  try {
    /** One `pea host call` of the native read under an explicit action id: what is left on disk. */
    const run = async (c: string, id: string, reply: Reply, session = "revit-a") => {
      h.answer(reply);
      const from = h.sent.length;
      const error = await peaHostCall(h, {
        key: READ,
        request: JSON.stringify(request),
        actionId: id,
        documentKey: KEY,
        bridgeSessionId: session,
      });
      const out = {
        threw: error?.message ?? null,
        onDisk: doOutboxOnDisk(h).includes(id),
        dispatched: h.sent.length - from,
      };
      evidence({ case: `r5-cli/${c}`, ...out });
      return out;
    };
    // Proven unsent on a first send: the record goes.
    const refused = await run(
      "first-send-refused-before-dispatch",
      randomUUID(),
      frame("refused", { code: "op.refused-before-dispatch" }),
    );
    expect(refused).toMatchObject({ onDisk: false, dispatched: 1 });
    const noSession = await run("first-send-no-such-session", randomUUID(), frame("ok"), "revit-z");
    expect(noSession).toMatchObject({ onDisk: false, dispatched: 0 });
    // Ran, or may have: the record stays.
    const failedId = randomUUID();
    const failed = await run(
      "read-ran-and-failed",
      failedId,
      frame("failed", { detail: "Sync s1 has no digest (skipped-zero-change)." }),
    );
    expect(failed).toMatchObject({ onDisk: true, dispatched: 1 });
    const unknownId = randomUUID();
    const unknown = await run(
      "read-outcome-unknown",
      unknownId,
      frame("refused", { code: BridgeWireCodes.AttemptOutcomeUnknown }),
    );
    expect(unknown).toMatchObject({ onDisk: true, dispatched: 1 });
    // A resend whose own attempt is refused before dispatch proves nothing about the first send.
    const resent = await run(
      "resend-refused-before-dispatch",
      failedId,
      frame("refused", { code: "op.refused-before-dispatch" }),
    );
    expect(resent).toMatchObject({ onDisk: true, dispatched: 1 });
  } finally {
    await h.close();
  }
});
