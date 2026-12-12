import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import type { Caller } from "@pe/host-contracts/agent";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { BridgeWireCodes, BridgeWireRoutes } from "@pe/host-contracts/pe-revit-contract";
import type { AttemptHost } from "@pe/host-internal/action-execution";
import { BridgeError } from "@pe/host-internal/bridge";
import { command, StepFailure } from "@pe/host-internal/command-executor";
import { makeDispatcher, type Session } from "@pe/host-internal/dispatch";
import { openPeDb } from "@pe/host-internal/sqlite";
import { Deferred, Effect, Exit, Fiber, FiberMap, Queue, Ref } from "effect";
import { FetchHttpClient } from "effect/http";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { bindActionDispatch, dispatchRefusal, markDispatched } from "../src/action-dispatch.ts";
import { ActionJournal, type FiberOwner } from "../src/action-journal.ts";
import { bindControl } from "../src/control.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { attachSdkBridge } from "../src/sdk-bridge.ts";
import { SdkBridgeDiscovery, type SdkBridgeSession } from "../src/sdk-bridge-discovery.ts";
import { sdkSession } from "../src/sdk-session.ts";
import { detachedBridge, sessionView, settle, testRegistry } from "./effect-test.ts";

const OP_KEY = "test.stop.integrity";
const HUMAN_CALLER = { kind: "human", via: "cli" } as const;

const makeFiberOwner = Effect.fnUntraced(function* () {
  const map = yield* FiberMap.make<string, unknown, unknown>();
  const run = yield* FiberMap.runtime(map)<AttemptHost>();
  return { map, fork: (id, effect) => run(id, effect) } satisfies FiberOwner;
});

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
      const frame = {
        incarnationId: "inc-stop-test",
        seq: 0,
        documents: [],
        lineage: [],
        modal: null,
      };
      res.write(`event: snapshot\nid: inc-stop-test:0\ndata: ${JSON.stringify(frame)}\n\n`);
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

function makeTestDispatcher() {
  return makeDispatcher({
    nativeDispatchDeclaration: () => undefined,
    command: () => undefined,
    commandLeafRefusal: () => null,
    bridgeValidateDispatch: async () => null,
    bridgeDispatchRefusal: async () => null,
    recordBridgeQueue: async () => ({}),
  });
}

describe("P-029 desktop Stop integrity witnesses (zero-mock)", () => {
  test("Witness 1: Stop winning between dispatchRefusal and markDispatched refuses 499 (notDispatched) and never sends POST /op/run", async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-p029-w1-"));
    const db = openPeDb(join(root, "pe.db"));
    let opRunCount = 0;
    const bridgeServer = await startLoopbackBridge(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === BridgeWireRoutes.OpRun) {
        opRunCount++;
        const parsed = JSON.parse(await readRequestBody(req)) as { requestId: string; key: string };
        sendJson(res, 200, {
          requestId: parsed.requestId,
          key: parsed.key,
          verdict: "ok",
          result: { unexpected: true },
        });
        return;
      }
      sendJson(res, 404, { verdict: "refused", code: BridgeWireCodes.UnknownRequest });
    });

    try {
      await settle(
        Effect.gen(function* () {
          const owners = { attempts: yield* makeFiberOwner(), cancels: yield* makeFiberOwner() };
          const journal = new ActionJournal(
            () => db,
            stateTree(root).directory("stop"),
            Date.now,
            undefined,
            undefined,
            owners,
          );
          const dispatcher = yield* makeTestDispatcher();
          const connected = yield* Deferred.make<void>();
          yield* attachSdkBridge(dispatcher, (event) =>
            event.kind === "connected"
              ? Deferred.succeed(connected, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(
            Effect.provideService(
              SdkBridgeDiscovery,
              Effect.succeed({
                sessions: [bridgeServer.endpoint],
                unreadable: new Set<string>(),
                complete: true,
              }),
            ),
          );
          yield* Deferred.await(connected);

          const actionId = `act-${randomUUID()}`;
          const stepStarted = yield* Deferred.make<string>();
          const releaseStep = yield* Deferred.make<void>();

          const executor = command(
            {
              says: "P-029 markDispatched race witness",
              needs: "nothing",
              effect: "command",
              dirties: [],
              input: z.object({}),
            } as const,
            z.null(),
            {
              bind: async () => ({ effects: [] }),
              cancel: () => Effect.succeed({ cancelled: true }),
              run: (_ctx, execution) =>
                execution
                  .step("native", OP_KEY, {}, (stepId) =>
                    Effect.gen(function* () {
                      yield* Deferred.succeed(stepStarted, stepId);
                      yield* Deferred.await(releaseStep);
                      return { done: true };
                    }),
                  )
                  .pipe(Effect.as(null)),
            },
          );
          journal.bindCommands({
            probe: async () => null,
            target: async () => {},
            resolve: () => executor,
          });

          yield* Effect.promise(() =>
            journal.invoke(
              { id: actionId, key: OP_KEY, target: { kind: "host" }, input: {} },
              { caller: HUMAN_CALLER, basis: null },
            ),
          );

          const stepId = yield* Deferred.await(stepStarted);

          // 1a. Confirm dispatchRefusal passes BEFORE Stop.
          expect(yield* Effect.promise(() => dispatchRefusal(stepId))).toBeNull();

          // 1b. Now exercise the exact sdk-bridge sendOp race window:
          // `dispatchRefusal` returns null, then Stop commits `cancellationRequested: true`
          // right before `sdk-bridge.ts` calls `markDispatched(requestId, "bridge")`.
          // Bind a second step id that delegates `dispatched` directly to the real `journal.markDispatched(stepId, t)`.
          const raceWireId = `wire-${randomUUID()}`;
          const unbindRace = bindActionDispatch(raceWireId, {
            refusal: async () => {
              const beforeStop = await journal.dispatchRefusal(stepId);
              expect(beforeStop).toBeNull();
              // Stop wins RIGHT AFTER dispatchRefusal returned null and BEFORE markDispatched!
              await journal.cancel(actionId);
              return beforeStop;
            },
            validate: async () => null,
            dispatched: (transport) => journal.markDispatched(stepId, transport),
          });

          try {
            const wireExit = yield* Effect.exit(
              dispatcher.invoke(
                OP_KEY,
                {},
                null,
                bridgeServer.endpoint.sessionId,
                { kind: "none" },
                raceWireId,
              ),
            );
            expect(Exit.isFailure(wireExit)).toBe(true);
            if (Exit.isFailure(wireExit)) {
              const err = wireExit.cause.reasons[0];
              expect(err?._tag).toBe("Fail");
              if (err && err._tag === "Fail") {
                const failure = err.error;
                expect(failure).toBeInstanceOf(BridgeError);
                if (failure instanceof BridgeError) {
                  expect(failure.statusCode).toBe(499);
                  expect(failure.evidence.notDispatched).toBe(true);
                }
              }
            }
          } finally {
            unbindRace();
          }

          // 1c. Also assert direct `markDispatched` on the cancelled step throws 499 StepFailure.
          const directErr = yield* Effect.promise(() =>
            markDispatched(stepId, "bridge").then(
              () => null,
              (error: unknown) => error,
            ),
          );
          expect(directErr).toBeInstanceOf(StepFailure);
          if (directErr instanceof StepFailure) {
            expect(directErr.status).toBe(499);
            expect(directErr.outcome).toBe("refused");
          }

          // POST /op/run MUST NEVER have been sent to the bridge, and `dispatchedAt` MUST NOT be stamped.
          expect(opRunCount).toBe(0);
          const storedRows = yield* Effect.promise(() => journal.list(undefined, actionId));
          expect(storedRows[0]?.cancellationRequested).toBe(true);
          expect(storedRows[0]?.steps.find((s) => s.id === stepId)?.dispatchedAt).toBeUndefined();

          yield* Deferred.succeed(releaseStep, undefined);
          yield* Effect.promise(() => journal.wait(actionId));
        }).pipe(
          Effect.scoped,
          Effect.provide(FetchHttpClient.layer),
          Effect.provide(NodeFileSystem.layer),
          Effect.provide(NodePath.layer),
        ),
      );
    } finally {
      await bridgeServer.close();
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Witness 1b (L-M2): run-level Stop inside markDispatched while cancellationRequested is still false refuses 499 (notDispatched) and never sends POST /op/run", async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-p029-lm2-"));
    const db = openPeDb(join(root, "pe.db"));
    let opRunCount = 0;
    const bridgeServer = await startLoopbackBridge(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === BridgeWireRoutes.OpRun) {
        opRunCount++;
        const parsed = JSON.parse(await readRequestBody(req)) as { requestId: string; key: string };
        sendJson(res, 200, {
          requestId: parsed.requestId,
          key: parsed.key,
          verdict: "ok",
          result: { unexpected: true },
        });
        return;
      }
      sendJson(res, 404, { verdict: "refused", code: BridgeWireCodes.UnknownRequest });
    });

    const runs = testRegistry();
    bindControl({ runs });
    const run = { thread: `thread-lm2-${randomUUID()}`, turn: `turn-${randomUUID()}` };
    expect(runs.register(run)).toBe(true);
    const peaCaller: Caller = {
      kind: "pea",
      context: `ctx-${run.thread}`,
      thread: run.thread,
      run,
      root: run,
    };

    try {
      await settle(
        Effect.gen(function* () {
          const owners = { attempts: yield* makeFiberOwner(), cancels: yield* makeFiberOwner() };
          const journal = new ActionJournal(
            () => db,
            stateTree(root).directory("stop-lm2"),
            Date.now,
            undefined,
            undefined,
            owners,
          );
          const dispatcher = yield* makeTestDispatcher();
          const connected = yield* Deferred.make<void>();
          yield* attachSdkBridge(dispatcher, (event) =>
            event.kind === "connected"
              ? Deferred.succeed(connected, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(
            Effect.provideService(
              SdkBridgeDiscovery,
              Effect.succeed({
                sessions: [bridgeServer.endpoint],
                unreadable: new Set<string>(),
                complete: true,
              }),
            ),
          );
          yield* Deferred.await(connected);

          const actionId = `act-${randomUUID()}`;
          const stepStarted = yield* Deferred.make<string>();
          const releaseStep = yield* Deferred.make<void>();

          const executor = command(
            {
              says: "P-029 L-M2 run-level Stop markDispatched witness",
              needs: "nothing",
              effect: "command",
              dirties: [],
              input: z.object({}),
            } as const,
            z.null(),
            {
              bind: async () => ({ effects: [] }),
              cancel: () => Effect.succeed({ cancelled: true }),
              run: (_ctx, execution) =>
                execution
                  .step("native", OP_KEY, {}, (stepId) =>
                    Effect.gen(function* () {
                      yield* Deferred.succeed(stepStarted, stepId);
                      yield* Deferred.await(releaseStep);
                      return { done: true };
                    }),
                  )
                  .pipe(Effect.as(null)),
            },
          );
          journal.bindCommands({
            probe: async () => null,
            target: async () => {},
            resolve: () => executor,
          });

          yield* Effect.promise(() =>
            journal.invoke(
              { id: actionId, key: OP_KEY, target: { kind: "host" }, input: {} },
              { caller: peaCaller, basis: null },
            ),
          );

          const stepId = yield* Deferred.await(stepStarted);

          // Exercise the exact L-M2 race window:
          // 1. `dispatchRefusal` passes while the Pea run is still open.
          // 2. `markDispatched` chains onto `journal.serial` BEFORE `runs.stop(run)` runs!
          // 3. `runs.stop(run)` executes synchronously while `journal.serial` is busy with a real
          //    `recordQueue` commit, so `subscribeRunChanges`'s async `cancellationRequested = true`
          //    commit queues BEHIND `markDispatched`.
          // 4. When `markDispatched` runs inside `journal.serial`, `row.cancellationRequested` is
          //    STILL `false` — ONLY `commandCheckpoint(originOf(caller))` catches the stopped run!
          const raceWireId = `wire-lm2-${randomUUID()}`;
          let sawCancellationFalseBeforeStop = false;
          const unbindRace = bindActionDispatch(raceWireId, {
            refusal: async () => {
              const beforeStop = await journal.dispatchRefusal(stepId);
              expect(beforeStop).toBeNull();
              return beforeStop;
            },
            validate: async () => null,
            dispatched: async (transport) => {
              const rowsBefore = await journal.list(undefined, actionId);
              sawCancellationFalseBeforeStop = !rowsBefore[0]?.cancellationRequested;
              // Occupy journal.serial with a real queue receipt, queue markDispatched right behind it,
              // then synchronously fire run-level Stop so subscribeRunChanges queues AFTER markDispatched!
              const queueCommit = journal.recordQueue(
                OP_KEY,
                stepId,
                bridgeServer.endpoint.sessionId,
                "started",
                1,
              );
              const markPromise = journal.markDispatched(stepId, transport);
              runs.stop(run);
              await queueCommit;
              return await markPromise;
            },
          });

          try {
            const wireExit = yield* Effect.exit(
              dispatcher.invoke(
                OP_KEY,
                {},
                null,
                bridgeServer.endpoint.sessionId,
                { kind: "none" },
                raceWireId,
              ),
            );
            expect(sawCancellationFalseBeforeStop).toBe(true);
            expect(Exit.isFailure(wireExit)).toBe(true);
            if (Exit.isFailure(wireExit)) {
              const err = wireExit.cause.reasons[0];
              expect(err?._tag).toBe("Fail");
              if (err && err._tag === "Fail") {
                const failure = err.error;
                expect(failure).toBeInstanceOf(BridgeError);
                if (failure instanceof BridgeError) {
                  expect(failure.statusCode).toBe(499);
                  expect(failure.evidence.notDispatched).toBe(true);
                }
              }
            }
          } finally {
            unbindRace();
          }

          // POST /op/run MUST NEVER have been sent, and `dispatchedAt` MUST remain unstamped.
          expect(opRunCount).toBe(0);
          const storedRows = yield* Effect.promise(() => journal.list(undefined, actionId));
          expect(storedRows[0]?.steps.find((s) => s.id === stepId)?.dispatchedAt).toBeUndefined();

          yield* Deferred.succeed(releaseStep, undefined);
          yield* Effect.promise(() => journal.wait(actionId));
        }).pipe(
          Effect.scoped,
          Effect.provide(FetchHttpClient.layer),
          Effect.provide(NodeFileSystem.layer),
          Effect.provide(NodePath.layer),
        ),
      );
    } finally {
      await bridgeServer.close();
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Witness 2: cancelOp posts immediately without blocking on held POST /op/run AND retries on unknown-request while inFlight", async () => {
    const registered = new Map<string, { verdict: "started" | "cancelled"; key: string }>();
    const cancelCounts = new Map<string, number>();

    let resolveImmediateRegistered!: () => void;
    const immediateRegistered = new Promise<void>((r) => {
      resolveImmediateRegistered = r;
    });
    let resolveImmediateCancelArrived!: () => void;
    const immediateCancelArrived = new Promise<void>((r) => {
      resolveImmediateCancelArrived = r;
    });

    let resolveRaceRunArrived!: () => void;
    const raceRunArrived = new Promise<void>((r) => {
      resolveRaceRunArrived = r;
    });
    let resolveRaceFirstCancel404!: () => void;
    const raceFirstCancel404 = new Promise<void>((r) => {
      resolveRaceFirstCancel404 = r;
    });

    const bridgeServer = await startLoopbackBridge(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "POST" && url.pathname === BridgeWireRoutes.OpRun) {
        const body = JSON.parse(await readRequestBody(req)) as { requestId: string; key: string };
        if (body.requestId === "req-immediate") {
          // Stop Bug 1B case: op is registered immediately, but POST /op/run HTTP response is HELD
          // until POST /op/req-immediate/cancel arrives!
          registered.set(body.requestId, { verdict: "started", key: body.key });
          resolveImmediateRegistered();
          await immediateCancelArrived;
          sendJson(res, 200, {
            requestId: body.requestId,
            key: body.key,
            verdict: "cancelled",
            detail: "Cancelled while POST /op/run was held",
          });
          return;
        }
        if (body.requestId === "req-race") {
          // P-029 Half B race: POST /op/run is held BEFORE registering the id until after
          // the first POST /op/req-race/cancel arrives and gets 404 op.unknown-request!
          resolveRaceRunArrived();
          await raceFirstCancel404;
          registered.set(body.requestId, { verdict: "started", key: body.key });
          sendJson(res, 200, {
            requestId: body.requestId,
            key: body.key,
            verdict: "started",
          });
          return;
        }
        sendJson(res, 200, {
          requestId: body.requestId,
          key: body.key,
          verdict: "ok",
          result: {},
        });
        return;
      }

      const cancelMatch = /^\/op\/([^/]+)\/cancel$/.exec(url.pathname);
      if (req.method === "POST" && cancelMatch) {
        const id = decodeURIComponent(cancelMatch[1]!);
        cancelCounts.set(id, (cancelCounts.get(id) ?? 0) + 1);
        const rec = registered.get(id);
        if (!rec) {
          sendJson(res, 404, {
            requestId: id,
            verdict: "refused",
            code: BridgeWireCodes.UnknownRequest,
            detail: "Unknown request id",
          });
          if (id === "req-race") resolveRaceFirstCancel404();
          return;
        }
        rec.verdict = "cancelled";
        if (id === "req-immediate") resolveImmediateCancelArrived();
        sendJson(res, 200, {
          requestId: id,
          key: rec.key,
          verdict: "cancelled",
          detail: "Revit accepted cancellation",
        });
        return;
      }

      const getMatch = /^\/op\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && getMatch) {
        const id = decodeURIComponent(getMatch[1]!);
        const rec = registered.get(id);
        if (!rec) {
          sendJson(res, 404, {
            requestId: id,
            verdict: "refused",
            code: BridgeWireCodes.UnknownRequest,
          });
          return;
        }
        sendJson(res, 200, {
          requestId: id,
          key: rec.key,
          verdict: rec.verdict,
          ...(rec.verdict === "cancelled" ? { detail: "Cancelled on retry" } : {}),
        });
        return;
      }

      sendJson(res, 404, { verdict: "refused", code: BridgeWireCodes.UnknownRoute });
    });

    try {
      await settle(
        Effect.gen(function* () {
          const dispatcher = yield* makeTestDispatcher();
          const connected = yield* Deferred.make<void>();
          yield* attachSdkBridge(dispatcher, (event) =>
            event.kind === "connected"
              ? Deferred.succeed(connected, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(
            Effect.provideService(
              SdkBridgeDiscovery,
              Effect.succeed({
                sessions: [bridgeServer.endpoint],
                unreadable: new Set<string>(),
                complete: true,
              }),
            ),
          );
          yield* Deferred.await(connected);

          // 2A. Stop Bug 1B: cancelOp MUST post immediately without waiting behind held POST /op/run.
          const immediateFiber = yield* Effect.forkChild(
            dispatcher.invoke(
              OP_KEY,
              {},
              null,
              bridgeServer.endpoint.sessionId,
              { kind: "none" },
              "req-immediate",
            ),
          );
          yield* Effect.promise(() => immediateRegistered);

          const immediateCancel = yield* dispatcher.invoke(
            "op.cancel",
            { requestId: "req-immediate" },
            null,
            bridgeServer.endpoint.sessionId,
            { kind: "none" },
            undefined,
          );
          expect(immediateCancel.value).toMatchObject({
            requestId: "req-immediate",
            cancelled: true,
          });
          expect(cancelCounts.get("req-immediate")).toBe(1);

          const immediateOpExit = yield* Fiber.await(immediateFiber);
          expect(Exit.isFailure(immediateOpExit)).toBe(true);
          if (Exit.isFailure(immediateOpExit)) {
            const err = immediateOpExit.cause.reasons[0];
            expect(err?._tag).toBe("Fail");
            if (err && err._tag === "Fail" && err.error instanceof BridgeError) {
              expect(err.error.statusCode).toBe(499);
            }
          }

          // 2B. P-029 Half B: cancelOp arrives BEFORE POST /op/run registers `req-race`, gets
          // 404 op.unknown-request while inFlight.has("req-race"), waits for availability, and
          // retries POST /op/req-race/cancel once POST /op/run makes it available!
          const raceFiber = yield* Effect.forkChild(
            dispatcher.invoke(
              OP_KEY,
              {},
              null,
              bridgeServer.endpoint.sessionId,
              { kind: "none" },
              "req-race",
            ),
          );
          yield* Effect.promise(() => raceRunArrived);

          const raceCancel = yield* dispatcher.invoke(
            "op.cancel",
            { requestId: "req-race" },
            null,
            bridgeServer.endpoint.sessionId,
            { kind: "none" },
            undefined,
          );
          expect(raceCancel.value).toMatchObject({
            requestId: "req-race",
            cancelled: true,
          });
          // First attempt got 404 op.unknown-request; retry delivered cancellation once available!
          expect(cancelCounts.get("req-race")).toBe(2);

          const raceOpExit = yield* Fiber.await(raceFiber);
          expect(Exit.isFailure(raceOpExit)).toBe(true);
          if (Exit.isFailure(raceOpExit)) {
            const err = raceOpExit.cause.reasons[0];
            expect(err?._tag).toBe("Fail");
            if (err && err._tag === "Fail" && err.error instanceof BridgeError) {
              expect(err.error.statusCode).toBe(499);
            }
          }
        }).pipe(Effect.scoped),
      );
    } finally {
      await bridgeServer.close();
    }
  });

  test("Witness 2b (L-M4): cancelOp starting before sendOp enters inFlight re-reads inFlight.get(id) on 404 unknown-request and retries once available", async () => {
    const registered = new Map<string, { verdict: "started" | "cancelled"; key: string }>();
    let cancelCount = 0;

    let resolveFirstCancelArrived!: () => void;
    const firstCancelArrived = new Promise<void>((r) => {
      resolveFirstCancelArrived = r;
    });
    let resolveOpRunArrived!: () => void;
    const opRunArrived = new Promise<void>((r) => {
      resolveOpRunArrived = r;
    });
    let resolveFirstCancelFinished!: () => void;
    const firstCancelFinished = new Promise<void>((r) => {
      resolveFirstCancelFinished = r;
    });

    const bridgeServer = await startLoopbackBridge(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "POST" && url.pathname === BridgeWireRoutes.OpRun) {
        const body = JSON.parse(await readRequestBody(req)) as { requestId: string; key: string };
        if (body.requestId === "req-late-send") {
          // By the time POST /op/run reaches the server, sendOp has ALREADY called
          // `inFlight.set("req-late-send", available)`. Release the held 1st cancel 404 now!
          resolveOpRunArrived();
          await firstCancelFinished;
          registered.set(body.requestId, { verdict: "started", key: body.key });
          sendJson(res, 200, {
            requestId: body.requestId,
            key: body.key,
            verdict: "started",
          });
          return;
        }
      }

      const cancelMatch = /^\/op\/([^/]+)\/cancel$/.exec(url.pathname);
      if (req.method === "POST" && cancelMatch) {
        const id = decodeURIComponent(cancelMatch[1]!);
        if (id === "req-late-send") {
          cancelCount++;
          if (cancelCount === 1) {
            // 1st cancel arrived BEFORE sendOp started (`postingBefore === undefined`).
            // Hold the 404 response until sendOp has entered `inFlight` and hit POST /op/run!
            resolveFirstCancelArrived();
            await opRunArrived;
            res.on("finish", () => resolveFirstCancelFinished());
            sendJson(res, 404, {
              requestId: id,
              verdict: "refused",
              code: BridgeWireCodes.UnknownRequest,
              detail: "Unknown request id before sendOp registered",
            });
            return;
          }
          const rec = registered.get(id);
          if (rec) {
            rec.verdict = "cancelled";
            sendJson(res, 200, {
              requestId: id,
              key: rec.key,
              verdict: "cancelled",
              detail: "Cancelled on L-M4 re-read retry",
            });
            return;
          }
        }
        sendJson(res, 404, {
          requestId: id,
          verdict: "refused",
          code: BridgeWireCodes.UnknownRequest,
        });
        return;
      }

      const getMatch = /^\/op\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && getMatch) {
        const id = decodeURIComponent(getMatch[1]!);
        const rec = registered.get(id);
        if (!rec) {
          sendJson(res, 404, {
            requestId: id,
            verdict: "refused",
            code: BridgeWireCodes.UnknownRequest,
          });
          return;
        }
        sendJson(res, 200, {
          requestId: id,
          key: rec.key,
          verdict: rec.verdict,
          ...(rec.verdict === "cancelled" ? { detail: "Cancelled on L-M4 re-read retry" } : {}),
        });
        return;
      }

      sendJson(res, 404, { verdict: "refused", code: BridgeWireCodes.UnknownRoute });
    });

    try {
      await settle(
        Effect.gen(function* () {
          const dispatcher = yield* makeTestDispatcher();
          const connected = yield* Deferred.make<void>();
          yield* attachSdkBridge(dispatcher, (event) =>
            event.kind === "connected"
              ? Deferred.succeed(connected, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(
            Effect.provideService(
              SdkBridgeDiscovery,
              Effect.succeed({
                sessions: [bridgeServer.endpoint],
                unreadable: new Set<string>(),
                complete: true,
              }),
            ),
          );
          yield* Deferred.await(connected);

          // 1. Start cancelOp BEFORE sendOp has ever been called (`postingBefore` is `undefined`!).
          const cancelFiber = yield* Effect.forkChild(
            dispatcher.invoke(
              "op.cancel",
              { requestId: "req-late-send" },
              null,
              bridgeServer.endpoint.sessionId,
              { kind: "none" },
              undefined,
            ),
          );
          yield* Effect.promise(() => firstCancelArrived);

          // 2. While the 1st cancel HTTP call is in flight at the server, start sendOp so
          //    `inFlight.set("req-late-send", available)` runs before the 1st cancel gets 404!
          const opFiber = yield* Effect.forkChild(
            dispatcher.invoke(
              OP_KEY,
              {},
              null,
              bridgeServer.endpoint.sessionId,
              { kind: "none" },
              "req-late-send",
            ),
          );

          // 3. cancelOp MUST re-read `inFlight.get("req-late-send")`, await `available`, and
          //    post POST /op/req-late-send/cancel a second time to deliver cancellation!
          const cancelResult = yield* Fiber.join(cancelFiber);
          expect(cancelResult.value).toMatchObject({
            requestId: "req-late-send",
            cancelled: true,
          });
          expect(cancelCount).toBe(2);

          const opExit = yield* Fiber.await(opFiber);
          expect(Exit.isFailure(opExit)).toBe(true);
          if (Exit.isFailure(opExit)) {
            const err = opExit.cause.reasons[0];
            expect(err?._tag).toBe("Fail");
            if (err && err._tag === "Fail" && err.error instanceof BridgeError) {
              expect(err.error.statusCode).toBe(499);
            }
          }
        }).pipe(Effect.scoped),
      );
    } finally {
      await bridgeServer.close();
    }
  });
});

describe("P-032 desktop dispatch and sdk-session regressions (zero-mock)", () => {
  test("sdkSession resolves { id } with year fallback and populates Resolved.how / Resolved.origin accurately", async () => {
    const now = Date.now();
    const controlled = sessionView({
      connected: true,
      sessionId: "bridge-ctrl-2026",
      sdkSessionId: "dev-26",
      processId: 4242,
      processStartUtcUnixMs: now,
      lane: hostOwnership.lane,
      sourceRoot: hostOwnership.sourceRoot,
      installedRoot: hostOwnership.installedRoot,
      serviceName: hostOwnership.serviceName,
      buildStamp: "stamp-26",
      state: {
        revitVersion: "2026",
        activeDocumentObservedAtUnixMs: now,
        openDocuments: [],
      },
    });
    const observed = sessionView({
      connected: true,
      sessionId: "bridge-obs-2025",
      sdkSessionId: null,
      processId: 4343,
      processStartUtcUnixMs: now,
      lane: hostOwnership.lane,
      sourceRoot: hostOwnership.sourceRoot,
      installedRoot: hostOwnership.installedRoot,
      serviceName: hostOwnership.serviceName,
      buildStamp: null,
      state: {
        revitVersion: "2025",
        activeDocumentObservedAtUnixMs: now,
        openDocuments: [],
      },
    });
    const bridge = detachedBridge({
      list: Effect.succeed([controlled, observed]),
    });

    const byYear = await settle(sdkSession(bridge, { session: { id: "2026" } }));
    expect(byYear.sessionId).toBe("bridge-ctrl-2026");
    expect(byYear.resolved.how).toBe("existing");
    expect(byYear.resolved.origin).toBe("bridge");
    expect(byYear.resolved.observedAtUtc).toBe(new Date(now).toISOString());

    const byExactId = await settle(sdkSession(bridge, { session: { id: "dev-26" } }));
    expect(byExactId.sessionId).toBe("bridge-ctrl-2026");
    expect(byExactId.resolved.how).toBe("pinned");
    expect(byExactId.resolved.origin).toBe("bridge");

    const byObservedPid = await settle(sdkSession(bridge, { session: { pid: 4343 } }));
    expect(byObservedPid.sessionId).toBe("bridge-obs-2025");
    expect(byObservedPid.resolved.how).toBe("observed");
    expect(byObservedPid.resolved.origin).toBe("observed");
  });

  test("dispatcher leave/cancelRequest splices queued jobs from session.line immediately with exact depth accounting", async () => {
    await settle(
      Effect.gen(function* () {
        const dispatcher = yield* makeTestDispatcher();
        const op1Started = yield* Deferred.make<void>();
        const releaseOp1 = yield* Deferred.make<void>();
        const testScope = yield* Effect.scope;
        let session!: Session;
        session = yield* dispatcher.register({
          sessionId: "sess-splice",
          processId: process.pid,
          processStartUtcUnixMs: Date.now(),
          state: sessionView({ connected: true, sessionId: "sess-splice" }).state!,
          transport: {
            lane: "dev",
            sourceRoot: null,
            installedRoot: null,
            serviceName: "test",
            sdkSessionId: "sdk-splice",
            buildStamp: null,
            cancelOp: (id) =>
              Effect.succeed({ requestId: id, cancelled: true, message: "cancelled" }),
            sendOp: (request) =>
              Effect.gen(function* () {
                if (request.requestId === "op-run") {
                  yield* Deferred.succeed(op1Started, undefined);
                  yield* Effect.forkIn(
                    Deferred.await(releaseOp1).pipe(
                      Effect.andThen(
                        Ref.get(session.requests).pipe(
                          Effect.flatMap((map) => {
                            const entry = map.get("op-run");
                            return entry
                              ? Deferred.succeed(entry.reply, {
                                  kind: "ok",
                                  value: { ok: true },
                                  ranOn: null,
                                })
                              : Effect.void;
                          }),
                        ),
                      ),
                    ),
                    testScope,
                  );
                }
              }),
          },
        });

        const f1 = yield* Effect.forkChild(
          dispatcher.invoke(OP_KEY, {}, null, "sess-splice", { kind: "none" }, "op-run"),
        );
        yield* Deferred.await(op1Started);

        const f2 = yield* Effect.forkChild(
          dispatcher.invoke(
            OP_KEY,
            { big: "x".repeat(1024) },
            null,
            "sess-splice",
            { kind: "none" },
            "op-queued-cancel",
          ),
        );
        // Wait until op-queued-cancel enters session.line.
        while ((yield* Ref.get(session.depth)) < 2) {
          yield* Effect.sleep("5 millis");
        }
        expect(Queue.sizeUnsafe(session.line)).toBe(1);

        // Cancel op-queued-cancel while op-run is still holding the worker.
        const cancelAnswer = yield* dispatcher.invoke(
          "op.cancel",
          { requestId: "op-queued-cancel" },
          null,
          "sess-splice",
          { kind: "none" },
          undefined,
        );
        expect(cancelAnswer.value).toMatchObject({
          cancelled: true,
          requestId: "op-queued-cancel",
        });
        const f2Exit = yield* Fiber.await(f2);
        expect(Exit.isFailure(f2Exit)).toBe(true);

        // The cancelled job MUST be spliced out of session.line immediately (not retained!) and depth decremented to 1.
        expect(Queue.sizeUnsafe(session.line)).toBe(0);
        expect(yield* Ref.get(session.depth)).toBe(1);

        yield* Deferred.succeed(releaseOp1, undefined);
        const f1Result = yield* Fiber.join(f1);
        expect(f1Result.value).toEqual({ ok: true });
        expect(yield* Ref.get(session.depth)).toBe(0);
      }).pipe(Effect.scoped),
    );
  });
});
