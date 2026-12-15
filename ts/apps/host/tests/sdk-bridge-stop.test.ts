/**
 * P-024 / P-029 desktop Stop integrity witnesses over real loopback HTTP+SSE Revit bridge,
 * real `desktopRevitTransportLayer`, and real `@pe/host-core` `RevitFleet` + `ActionJournal` + `RunRegistry`
 * (ZERO mocks!).
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import type { Caller } from "@pe/host-contracts/agent";
import { BridgeWireCodes, BridgeWireRoutes } from "@pe/host-contracts/pe-revit-contract";
import {
  ActionJournal,
  HomeRead,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RunRegistry,
  WorkRead,
  writer,
  type Command,
  type RequestIdentityValue,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import type { SdkBridgeSession } from "../src/local/revit-discovery.ts";
import { settle, settleSync } from "./effect-test.ts";

const OP_KEY = "test.stop.integrity";
const HUMAN_ID: RequestIdentityValue = {
  requestId: "req-stop-human",
  caller: { kind: "human", via: "cli" },
  readOnly: false,
};

const turnOf = (thread: string, turn: string): Caller => {
  const run = { thread, turn };
  return { kind: "pea", context: `ctx-${thread}`, thread, run, root: run };
};

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

interface LoopbackSdkBridge {
  readonly endpoint: SdkBridgeSession;
  readonly close: () => Promise<void>;
}

async function startLoopbackBridge(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<LoopbackSdkBridge> {
  const token = `tok-${randomUUID()}`;
  const sseStreams = new Set<ServerResponse>();
  const tokenHeader = BridgeWireRoutes.TokenHeader.toLowerCase();
  const server = createServer((req, res) => {
    if (req.headers[tokenHeader] !== token) {
      sendJson(res, 401, { verdict: "refused", code: BridgeWireCodes.Unauthorized });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === BridgeWireRoutes.Events) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      sseStreams.add(res);
      res.on("close", () => sseStreams.delete(res));
      res.write(
        `event: snapshot\nid: inc-stop-test:0\ndata: ${JSON.stringify({
          incarnationId: "inc-stop-test",
          seq: 0,
          documents: [],
          lineage: [],
          modal: null,
        })}\n\n`,
      );
      return;
    }
    void Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { verdict: "failed", detail: String(error) });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const now = Date.now();
  const endpoint: SdkBridgeSession = {
    sessionId: `bridge-${randomUUID()}`,
    sdkSessionId: `sdk-${randomUUID()}`,
    processId: process.pid,
    processStartUtc: new Date(now).toISOString(),
    processStartUtcUnixMs: now,
    year: 2026,
    instanceId: `inst-${randomUUID()}`,
    buildStamp: "test-stamp",
    port,
    token,
  };

  return {
    endpoint,
    close: async () => {
      for (const stream of sseStreams) stream.end();
      sseStreams.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function bootCoreWithBridge(
  root: string,
  endpoint: SdkBridgeSession,
  scope: Scope.Closeable,
) {
  const config = resolveDesktopHostConfig();
  const layer = desktopHostLayer(config, {
    ports: {
      authorityDb: { path: join(root, "pe.db"), walCheckpointInterval: null },
      cacheDb: { path: join(root, "cache.db") },
      blobs: { rootDir: join(root, "blobs") },
      revitTransport: {
        discover: Effect.succeed({
          sessions: [endpoint],
          unreadable: new Set<string>(),
          complete: true,
        }),
        pollInterval: "50 millis",
      },
    },
  });
  const ctx = await settle(Layer.buildWithScope(layer, scope));
  const fleet = Context.get(ctx, RevitFleet);
  const journal = Context.get(ctx, ActionJournal);
  const runs = Context.get(ctx, RunRegistry);
  const revitRead = Context.get(ctx, RevitRead);
  const workRead = Context.get(ctx, WorkRead);
  const homeRead = Context.get(ctx, HomeRead);
  for (let i = 0; i < 100; i++) {
    const roster = await settle(fleet.roster);
    if (roster.sessions.some((s) => s.sessionId === endpoint.sessionId)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  return { fleet, journal, runs, revitRead, workRead, homeRead };
}

describe("P-024 / P-029 desktop Stop integrity witnesses on @pe/host-core (zero-mock)", () => {
  test("Witness 1 (J-M1): Stop winning before dispatch refuses 499 (notDispatched) and never sends POST /op/run", async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-p029-w1-"));
    const scope = Scope.makeUnsafe();
    let opRunCount = 0;
    const firstEntered = Deferred.makeUnsafe<void>();
    const releaseFirst = Deferred.makeUnsafe<void>();

    const bridge = await startLoopbackBridge(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === BridgeWireRoutes.OpRun) {
        opRunCount++;
        const parsed = JSON.parse(await readRequestBody(req)) as { requestId: string; key: string };
        if (opRunCount === 1) {
          settleSync(Deferred.succeed(firstEntered, undefined));
          await settle(Deferred.await(releaseFirst));
        }
        sendJson(res, 200, {
          requestId: parsed.requestId,
          key: parsed.key,
          verdict: "ok",
          result: { count: opRunCount },
        });
        return;
      }
      sendJson(res, 404, { verdict: "refused", code: BridgeWireCodes.UnknownRequest });
    });

    // Teardown runs after the checks, always, and vitest reports its failure beside theirs.
    onTestFinished(async () => {
      settleSync(Deferred.succeed(releaseFirst, undefined));
      await settle(Scope.close(scope, Exit.void));
      await bridge.close();
      // The authority layer borrows the process-shared pe.db; whoever boots the host closes it
      // (as `plugin.ts` does). Its open handles otherwise pin the directory on Windows.
      closeSharedPeDb(join(root, "pe.db"));
      rmSync(root, { recursive: true, force: true });
    });
    const { journal, runs, revitRead, workRead, homeRead } = await bootCoreWithBridge(
      root,
      bridge.endpoint,
      scope,
    );
    const by = await settle(writer(HUMAN_ID).pipe(Effect.provideService(RunRegistry, runs)));
    const runSessionCmd = (id: string, input: Record<string, unknown>) =>
      journal
        .execute(
          {
            key: OP_KEY,
            bind: () =>
              Effect.succeed({
                prepared: null,
                claims: [],
                consumes: [],
                footprint: [],
                target: { kind: "session", session: bridge.endpoint.sessionId },
              }),
            run: (_p, step) =>
              step
                .native({
                  key: OP_KEY,
                  sessionId: bridge.endpoint.sessionId,
                  body: input,
                  target: null,
                })
                .pipe(Effect.as({})),
          },
          input,
          by,
          { id, target: { kind: "session", session: bridge.endpoint.sessionId }, wait: false },
        )
        .pipe(
          Effect.provideService(RevitRead, revitRead),
          Effect.provideService(WorkRead, workRead),
          Effect.provideService(HomeRead, homeRead),
          Effect.provide(FeedDepsNoopLayer),
        );

    // Hold the session's serial slot with command 1.
    const act1 = `act-hold-${randomUUID()}`;
    await settle(runSessionCmd(act1, { first: true }));
    await settle(Deferred.await(firstEntered));

    // Queue command 2 behind it, then cancel command 2 BEFORE it ever enters POST /op/run.
    const act2 = `act-stop-${randomUUID()}`;
    await settle(runSessionCmd(act2, { second: true }));
    await settle(journal.cancel(act2, by));

    settleSync(Deferred.succeed(releaseFirst, undefined));
    const [r1, r2] = await Promise.all([settle(journal.wait(act1)), settle(journal.wait(act2))]);
    expect(r1.state).toBe("succeeded");
    expect(r2.state).toBe("cancelled");
    if (r2.state === "cancelled") {
      expect(r2.notDispatched).toBe(true);
    }
    const r2Step = r2.steps[0];
    expect(r2Step?.state).toBe("cancelled");
    if (r2Step?.state === "cancelled") {
      expect(r2Step.status).toBe(499);
    }
    // Only command 1 ever hit POST /op/run on Revit!
    expect(opRunCount).toBe(1);
  }, 15_000);

  test("Witness 1b (J-M2 / L-M2): run-level Stop blocks an uncommitted step with 499 (notDispatched) and never sends POST /op/run", async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-p029-w1b-"));
    const scope = Scope.makeUnsafe();
    let opRunCount = 0;

    const bridge = await startLoopbackBridge(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === BridgeWireRoutes.OpRun) {
        opRunCount++;
        const parsed = JSON.parse(await readRequestBody(req)) as { requestId: string; key: string };
        sendJson(res, 200, {
          requestId: parsed.requestId,
          key: parsed.key,
          verdict: "ok",
          result: {},
        });
        return;
      }
      sendJson(res, 404, { verdict: "refused", code: BridgeWireCodes.UnknownRequest });
    });

    // Teardown runs after the checks, always, and vitest reports its failure beside theirs.
    onTestFinished(async () => {
      await settle(Scope.close(scope, Exit.void));
      await bridge.close();
      // The authority layer borrows the process-shared pe.db; whoever boots the host closes it
      // (as `plugin.ts` does). Its open handles otherwise pin the directory on Windows.
      closeSharedPeDb(join(root, "pe.db"));
      rmSync(root, { recursive: true, force: true });
    });
    const { journal, runs, revitRead, workRead, homeRead } = await bootCoreWithBridge(
      root,
      bridge.endpoint,
      scope,
    );
    const pea = turnOf("thread-lm2", "turn-lm2");
    await settle(runs.open({ thread: "thread-lm2", turn: "turn-lm2" }, [], false));
    const peaId: RequestIdentityValue = {
      requestId: "req-pea-lm2",
      caller: pea,
      readOnly: false,
    };
    const by = await settle(writer(peaId).pipe(Effect.provideService(RunRegistry, runs)));

    const stopBeforeStepCommand: Command<Record<string, never>, Record<string, never>> = {
      key: OP_KEY,
      bind: () =>
        Effect.succeed({
          target: { kind: "session", session: bridge.endpoint.sessionId },
          claims: [],
          consumes: [],
          footprint: [],
          prepared: {},
        }),
      run: (_prepared, step) =>
        Effect.gen(function* () {
          // Run stops right before the command dispatches its Revit step!
          yield* runs.apply({
            type: "stop-requested",
            thread: "thread-lm2",
            turn: "turn-lm2",
          });
          const dispatched = yield* step.native({
            key: OP_KEY,
            sessionId: bridge.endpoint.sessionId,
            body: {},
            target: null,
          });
          expect(dispatched.outcome).toMatchObject({ kind: "cancelled", notDispatched: true });
          return { result: null };
        }),
    };

    const actId = `act-lm2-${randomUUID()}`;
    const receipt = await settle(
      journal
        .execute(stopBeforeStepCommand, {}, by, { id: actId, wait: true })
        .pipe(
          Effect.provide(FeedDepsNoopLayer),
          Effect.provideService(RevitRead, revitRead),
          Effect.provideService(WorkRead, workRead),
          Effect.provideService(HomeRead, homeRead),
          Effect.provideService(RequestIdentity, peaId),
        ),
    );
    expect(receipt.state).toBe("cancelled");
    const step0 = receipt.steps[0];
    expect(step0?.state).toBe("cancelled");
    if (step0?.state === "cancelled") {
      expect(step0.status).toBe(499);
      expect(step0.notDispatched).toBe(true);
    }
    expect(opRunCount).toBe(0);
  }, 15_000);

  test("Witness 2 (J-M3): cancel posts POST /op/:id/cancel concurrently with held POST /op/run and settles cancelled", async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-p029-w2-"));
    const scope = Scope.makeUnsafe();
    const runStarted = Deferred.makeUnsafe<string>();
    const releaseRun = Deferred.makeUnsafe<void>();
    const cancelHits: string[] = [];

    const bridge = await startLoopbackBridge(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === BridgeWireRoutes.OpRun) {
        const parsed = JSON.parse(await readRequestBody(req)) as { requestId: string; key: string };
        settleSync(Deferred.succeed(runStarted, parsed.requestId));
        await settle(Deferred.await(releaseRun));
        sendJson(res, 200, {
          requestId: parsed.requestId,
          key: parsed.key,
          verdict: "cancelled",
        });
        return;
      }
      const match = /^\/op\/([^/]+)\/cancel$/.exec(url.pathname);
      if (req.method === "POST" && match) {
        const id = decodeURIComponent(match[1]!);
        cancelHits.push(id);
        settleSync(Deferred.succeed(releaseRun, undefined));
        sendJson(res, 200, { requestId: id, verdict: "cancelled" });
        return;
      }
      sendJson(res, 404, { verdict: "refused", code: BridgeWireCodes.UnknownRequest });
    });

    // Teardown runs after the checks, always, and vitest reports its failure beside theirs.
    onTestFinished(async () => {
      settleSync(Deferred.succeed(releaseRun, undefined));
      await settle(Scope.close(scope, Exit.void));
      await bridge.close();
      // The authority layer borrows the process-shared pe.db; whoever boots the host closes it
      // (as `plugin.ts` does). Its open handles otherwise pin the directory on Windows.
      closeSharedPeDb(join(root, "pe.db"));
      rmSync(root, { recursive: true, force: true });
    });
    const { journal, runs, revitRead, workRead, homeRead } = await bootCoreWithBridge(
      root,
      bridge.endpoint,
      scope,
    );
    const by = await settle(writer(HUMAN_ID).pipe(Effect.provideService(RunRegistry, runs)));

    const actId = `act-w2-${randomUUID()}`;
    await settle(
      journal
        .execute(
          {
            key: OP_KEY,
            bind: () =>
              Effect.succeed({
                prepared: null,
                claims: [],
                consumes: [],
                footprint: [],
                target: { kind: "session", session: bridge.endpoint.sessionId },
              }),
            run: (_p, step) =>
              step
                .native({
                  key: OP_KEY,
                  sessionId: bridge.endpoint.sessionId,
                  body: {},
                  target: null,
                })
                .pipe(Effect.as({})),
          },
          {},
          by,
          {
            id: actId,
            target: { kind: "session", session: bridge.endpoint.sessionId },
            wait: false,
          },
        )
        .pipe(
          Effect.provideService(RevitRead, revitRead),
          Effect.provideService(WorkRead, workRead),
          Effect.provideService(HomeRead, homeRead),
          Effect.provide(FeedDepsNoopLayer),
        ),
    );
    const stepId = await settle(Deferred.await(runStarted));

    // Cancel MUST hit POST /op/:id/cancel concurrently without blocking behind held POST /op/run.
    const cancelResult = await settle(journal.cancel(actId, by));
    expect(cancelResult.signalled).toBe(true);

    const final = await settle(journal.wait(actId));
    expect(cancelHits).toEqual([stepId]);
    expect(final.state).toBe("cancelled");
    expect(final.cancellationRequested).toBe(true);
  }, 15_000);

  test("Witness 2b (L-M4): cancel racing before POST /op/run finishes reaches Revit and cancels the live attempt", async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-p029-w2b-"));
    const scope = Scope.makeUnsafe();
    const runStarted = Deferred.makeUnsafe<string>();
    const releaseRun = Deferred.makeUnsafe<void>();
    let cancelCount = 0;

    const bridge = await startLoopbackBridge(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === BridgeWireRoutes.OpRun) {
        const parsed = JSON.parse(await readRequestBody(req)) as { requestId: string; key: string };
        settleSync(Deferred.succeed(runStarted, parsed.requestId));
        await settle(Deferred.await(releaseRun));
        sendJson(res, 200, {
          requestId: parsed.requestId,
          key: parsed.key,
          verdict: "cancelled",
        });
        return;
      }
      const match = /^\/op\/([^/]+)\/cancel$/.exec(url.pathname);
      if (req.method === "POST" && match) {
        cancelCount++;
        const id = decodeURIComponent(match[1]!);
        settleSync(Deferred.succeed(releaseRun, undefined));
        sendJson(res, 200, { requestId: id, verdict: "cancelled" });
        return;
      }
      sendJson(res, 404, { verdict: "refused", code: BridgeWireCodes.UnknownRequest });
    });

    // Teardown runs after the checks, always, and vitest reports its failure beside theirs.
    onTestFinished(async () => {
      settleSync(Deferred.succeed(releaseRun, undefined));
      await settle(Scope.close(scope, Exit.void));
      await bridge.close();
      // The authority layer borrows the process-shared pe.db; whoever boots the host closes it
      // (as `plugin.ts` does). Its open handles otherwise pin the directory on Windows.
      closeSharedPeDb(join(root, "pe.db"));
      rmSync(root, { recursive: true, force: true });
    });
    const { fleet } = await bootCoreWithBridge(root, bridge.endpoint, scope);
    const reqId = `req-lm4-${randomUUID()}`;
    const dispatchPromise = settle(
      fleet.dispatch({
        requestId: reqId,
        intentSha: "a".repeat(64) as never,
        sessionId: bridge.endpoint.sessionId,
        key: OP_KEY,
        body: {},
        target: null,
        via: null,
      }),
    );
    await settle(Deferred.await(runStarted));
    await settle(fleet.cancel(reqId));
    const dispatched = await dispatchPromise;
    expect(cancelCount).toBe(1);
    expect(dispatched.outcome.kind).toBe("cancelled");
  }, 15_000);
});
