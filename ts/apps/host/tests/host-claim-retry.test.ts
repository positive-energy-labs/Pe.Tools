import { readCredential, reveal } from "@pe/host-contracts/credential-read";
import { effectTest, settle, settleSync, testInputContext } from "./effect-test.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Exit, Fiber, Layer, Cause } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { NetAddress } from "effect/net";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, test, vi, type MockInstance } from "vite-plus/test";
import type { ServiceHostHandle } from "@pe/host-contracts/pe-service-host";
import { makeHttpLive } from "../src/app.ts";
import { RevitBridgeLive } from "../src/bridge.ts";
import { HostLifecycle, ServiceFileLive, type ClaimTelemetry } from "../src/host-lifecycle.ts";
import { hostOwnership, type HostLane } from "../src/host-ownership.ts";

const unverified = "The host process start time could not be verified.";
const policyRefusal =
  "service 'host' is held by a live installed host and this launch's policy does not permit evicting it";

type ClaimResult = Awaited<
  ReturnType<typeof import("@pe/host-contracts/pe-service-host").claimServiceHost>
>;
// `script` replaces the SDK claim: each call consumes the next result, and the last repeats.
const claim = vi.hoisted(() => ({
  script: null as null | (() => Promise<unknown>),
  calls: 0,
}));
vi.mock("@pe/host-contracts/pe-service-host", async (original) => {
  const sdk = await original<typeof import("@pe/host-contracts/pe-service-host")>();
  return {
    ...sdk,
    claimServiceHost: async (...args: Parameters<typeof sdk.claimServiceHost>) => {
      if (!claim.script) return sdk.claimServiceHost(...args);
      claim.calls++;
      return claim.script();
    },
    // The scripted claim owns no state, so nothing it "claims" may leave files behind.
    rememberServicePort: async () => {},
  };
});
vi.mock("../src/control.ts", async (original) => ({
  ...(await original<typeof import("../src/control.ts")>()),
  writeTerminalContext: () => ({ retire() {} }),
}));

const fakeHandle: ServiceHostHandle = {
  serviceFile: {
    schemaVersion: 3,
    instanceId: "claim-retry-test",
    pid: process.pid,
    processStartUtc: new Date(0).toISOString(),
    port: 1,
    version: "0.0.0-test",
    lane: "installed",
    token: readCredential("test:claim-retry", () => "claim-retry-token"),
  },
  release: async () => {},
};
const scripted = (results: readonly ClaimResult[]) => {
  claim.calls = 0;
  claim.script = async () => results[Math.min(claim.calls - 1, results.length - 1)]!;
};
const refusal = (reason: string): ClaimResult => ({ claimed: false, reason });
const claimed: ClaimResult = { claimed: true, handle: fakeHandle };

const priorLane = hostOwnership.lane;
type ConsoleSpy = MockInstance<(...data: unknown[]) => void>;
let warn: ConsoleSpy;
let error: ConsoleSpy;
beforeEach(() => {
  // The installed lane reports its version from the payload manifest at the install root.
  mkdirSync(hostOwnership.rootPath, { recursive: true });
  writeFileSync(join(hostOwnership.rootPath, "product.payloads.json"), '{"version":"0.0.0-test"}');
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  claim.script = null;
  vi.restoreAllMocks();
  Object.assign(hostOwnership, { lane: priorLane });
  rmSync(join(hostOwnership.rootPath, "product.payloads.json"), { force: true });
});

const loggedLines = (spy: ConsoleSpy) => spy.mock.calls.map((call) => String(call[0]));

/** `ServiceFileLive` alone, on a server stand-in, so the claim's retry schedule runs on the test clock. */
const buildServiceFile = (extra: Partial<HostLifecycle["Service"]> = {}) =>
  Effect.gen(function* () {
    const handle = yield* Deferred.make<ServiceHostHandle>();
    const latch = yield* Deferred.make<void>();
    const server = Layer.succeed(
      HttpServer.HttpServer,
      HttpServer.make({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 1),
        serve: () => Effect.void,
      }),
    );
    const built = yield* Effect.forkChild(
      Layer.build(
        ServiceFileLive.pipe(
          Layer.provide(server),
          Layer.provide(Layer.succeed(HostLifecycle, { handle, latch, ...extra })),
        ),
      ),
    );
    return { handle, built };
  });
const advance = (seconds: number) =>
  Effect.forEach(Array.from({ length: seconds }), () => TestClock.adjust("1 second"), {
    discard: true,
  });

for (const lane of ["installed", "dev"] as const satisfies readonly HostLane[]) {
  effectTest(
    `${lane} lane retries an unverifiable host start time until a later claim succeeds`,
    () =>
      Effect.gen(function* () {
        Object.assign(hostOwnership, { lane });
        scripted([refusal(unverified), refusal(unverified), claimed]);
        const { handle, built } = yield* buildServiceFile();
        yield* advance(3);
        yield* Fiber.join(built);
        expect(yield* Deferred.isDone(handle)).toBe(true);
        expect(claim.calls).toBe(3);
        expect(
          loggedLines(warn).filter(
            (line) => line === `pe-host retrying service claim: ${unverified}`,
          ),
        ).toHaveLength(2);
        expect(error).not.toHaveBeenCalled();
      }),
  );

  effectTest(`${lane} lane reports the attempts and time its claim took when it binds`, () =>
    Effect.gen(function* () {
      Object.assign(hostOwnership, { lane });
      scripted([refusal(unverified), refusal(unverified), claimed]);
      const bound: ClaimTelemetry[] = [];
      const { built } = yield* buildServiceFile({ onBound: (_port, claim) => bound.push(claim) });
      yield* advance(3);
      yield* Fiber.join(built);
      expect(bound).toHaveLength(1);
      // Two one-second retry gaps on the test clock: three attempts, two seconds.
      expect(bound[0]).toMatchObject({ claimAttempts: 3, claimMs: 2_000 });
      expect(bound[0]!.bootToListenMs).toBeGreaterThanOrEqual(0);
    }),
  );

  effectTest(`${lane} lane records a refused claim once, with its attempts, before dying`, () =>
    Effect.gen(function* () {
      Object.assign(hostOwnership, { lane });
      scripted([refusal(unverified)]);
      const refused: Array<{ reason: string; claim: ClaimTelemetry }> = [];
      const { built } = yield* buildServiceFile({
        onClaimRefused: async (reason, claim) => void refused.push({ reason, claim }),
      });
      yield* advance(10);
      const exit = yield* Fiber.await(built);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({
        reason: unverified,
        claim: { claimAttempts: 7, claimMs: 6_000 },
      });
    }),
  );

  effectTest(
    `${lane} lane dies on a refused claim even when its fault recording fails or hangs`,
    () =>
      Effect.gen(function* () {
        Object.assign(hostOwnership, { lane });
        for (const onClaimRefused of [
          () => Promise.reject(new Error("journal unavailable")),
          () => new Promise<void>(() => {}),
        ]) {
          scripted([refusal(policyRefusal)]);
          const { built } = yield* buildServiceFile({ onClaimRefused });
          // A policy refusal is not retried; only the two-second bound can delay the die.
          yield* advance(3);
          const exit = yield* Fiber.await(built);
          expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(
            `host service claim refused: ${policyRefusal}`,
          );
          expect(claim.calls).toBe(1);
        }
      }),
  );

  effectTest(`${lane} lane gives up after the retry budget and logs the refusal before dying`, () =>
    Effect.gen(function* () {
      Object.assign(hostOwnership, { lane });
      scripted([refusal(unverified)]);
      const { built } = yield* buildServiceFile();
      yield* advance(10);
      const exit = yield* Fiber.await(built);
      // One attempt plus six retries, matching the dev lease-contention budget.
      expect(claim.calls).toBe(7);
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(
        `host service claim refused: ${unverified}`,
      );
      expect(loggedLines(error)).toEqual([`pe-host service claim refused: ${unverified}`]);
    }),
  );

  effectTest(`${lane} lane does not retry a policy refusal`, () =>
    Effect.gen(function* () {
      Object.assign(hostOwnership, { lane });
      scripted([refusal(policyRefusal), claimed]);
      const { handle, built } = yield* buildServiceFile();
      yield* advance(10);
      const exit = yield* Fiber.await(built);
      expect(claim.calls).toBe(1);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* Deferred.isDone(handle)).toBe(false);
      expect(loggedLines(error)).toEqual([`pe-host service claim refused: ${policyRefusal}`]);
      expect(loggedLines(warn).some((line) => line.includes("retrying service claim"))).toBe(false);
    }),
  );
}

/**
 * A route graph whose finalizer is held open, standing in for the T3 sidecar stop that waits up to
 * 18s. `serverClosed` resolves when the node server finished closing; the finalizer only ends after
 * the test has seen that, so a socket close ordered after the routes would deadlock the test.
 */
// Under 1MB, the platform ends a reply without waiting for its flush, so each handler completes
// while its reply sits unflushed. `padCount` replies together exceed the loopback socket buffers.
const padBytes = 900 * 1024;
const padCount = 40;
const slowRoutes = () => {
  let releaseBuild!: () => void;
  // Holds the route graph's build open, the window between the listener binding and the handler attaching.
  const buildMayEnd = new Promise<void>((resolve) => (releaseBuild = resolve));
  let releaseRoutes!: () => void;
  const routesMayEnd = new Promise<void>((resolve) => (releaseRoutes = resolve));
  const order: string[] = [];
  const nodeServer = createServer();
  const serverClosed = new Promise<void>((resolve) =>
    nodeServer.once("close", () => {
      order.push("server-closed");
      resolve();
    }),
  );
  const finalizer = Layer.effectDiscard(
    Effect.addFinalizer(() =>
      Effect.promise(async () => {
        order.push("routes-teardown-started");
        await routesMayEnd;
        order.push("routes-teardown-finished");
      }),
    ),
  );
  // `/pad` replies are what back a paused client up.
  const padBody = "x".repeat(padBytes);
  const pad = HttpRouter.add("GET", "/pad", () => Effect.succeed(HttpServerResponse.text(padBody)));
  const routes = Layer.mergeAll(finalizer, pad);
  // Only the startup-window test builds the gated graph; every other test uses the ungated `routes`.
  const gate = Layer.effectDiscard(Effect.promise(() => buildMayEnd));
  return {
    nodeServer,
    serverClosed,
    routes,
    gatedRoutes: Layer.mergeAll(routes, gate),
    order,
    releaseRoutes,
    releaseBuild,
  };
};

const launchHost = (
  fixture: ReturnType<typeof slowRoutes>,
  lifecycle: HostLifecycle["Service"],
  routes: Layer.Layer<never> = fixture.routes as never,
) =>
  // The launch root's shape: the shutdown latch ends the launch, which unwinds the scope. It runs
  // detached on real time, as the installed root does, so the test can drive real sockets against it.
  settleSync(
    Effect.forkDetach(
      Effect.raceFirst(
        Layer.launch(
          makeHttpLive({
            inputs: testInputContext(),
            capabilities: { revit: true },
            revitCompositionFactory: () => ({ provider: RevitBridgeLive, routes }) as never,
            lifecycle,
            nodeServer: fixture.nodeServer,
            port: 0,
            webRoot: null,
          }).pipe(Layer.provide(ActionJournalService.live(null))),
        ),
        Deferred.await(lifecycle.latch),
      ),
    ),
  );

test("a failed claim closes the listener before a slow route finalizer finishes", async () => {
  Object.assign(hostOwnership, { lane: "installed" });
  scripted([refusal(policyRefusal)]);
  const fixture = slowRoutes();
  const handle = settleSync(Deferred.make<ServiceHostHandle>());
  const latch = settleSync(Deferred.make<void>());
  const fiber = launchHost(fixture, { handle, latch });
  try {
    await fixture.serverClosed;
    expect(fixture.nodeServer.listening).toBe(false);
    // While the route finalizer is still running the port is closed, never a 503 fallback.
    expect(fixture.order).toEqual(["routes-teardown-started", "server-closed"]);
    expect(loggedLines(error)).toEqual([`pe-host service claim refused: ${policyRefusal}`]);
  } finally {
    fixture.releaseRoutes();
    await settle(Fiber.await(fiber));
  }
  expect(fixture.order).toEqual([
    "routes-teardown-started",
    "server-closed",
    "routes-teardown-finished",
  ]);
}, 15_000);

/**
 * Launches the host on the real SDK claim (it issues the token the shutdown route checks) and runs
 * `body` against it, then releases the route finalizer and unwinds the launch.
 */
const withClaimedHost = async (
  fixture: ReturnType<typeof slowRoutes>,
  body: (host: { readonly port: number; readonly token: string }) => Promise<void>,
) => {
  const localAppData = mkdtempSync(join(tmpdir(), "pe-claim-retry-"));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  claim.script = null;
  const handle = settleSync(Deferred.make<ServiceHostHandle>());
  const latch = settleSync(Deferred.make<void>());
  const fiber = launchHost(fixture, { handle, latch });
  try {
    const acquired = await settle(Deferred.await(handle));
    await body({
      port: acquired.serviceFile.port,
      token: reveal(acquired.serviceFile.token),
    });
  } finally {
    fixture.releaseRoutes();
    await settle(Fiber.interrupt(fiber));
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    rmSync(localAppData, { recursive: true, force: true });
  }
};

test("graceful shutdown answers 200 and closes the listener before a slow route finalizer finishes", async () => {
  const fixture = slowRoutes();
  await withClaimedHost(fixture, async ({ port, token }) => {
    const base = `http://127.0.0.1:${port}`;
    const shutdown = await fetch(`${base}/admin/shutdown`, {
      method: "POST",
      headers: { "x-pe-service-token": token },
      signal: AbortSignal.timeout(5_000),
    });
    expect(shutdown.status).toBe(200);
    expect(await shutdown.json()).toMatchObject({ shuttingDown: true });
    await fixture.serverClosed;
    expect(fixture.nodeServer.listening).toBe(false);
    expect(fixture.order).toEqual(["routes-teardown-started", "server-closed"]);
    await expect(
      fetch(`${base}/host/status`, { signal: AbortSignal.timeout(2_000) }),
    ).rejects.toThrow();
  });
}, 15_000);

/**
 * A raw client that pipelines `/pad` replies and `POST /admin/shutdown` while not reading. The
 * server queues the shutdown reply behind the unread pad replies, so when teardown starts that
 * response is ended but not flushed (`writableEnded && !writableFinished`).
 */
const pipelineWhilePaused = async (
  fixture: ReturnType<typeof slowRoutes>,
  host: { readonly port: number; readonly token: string },
  // Node dispatches `Expect: 100-continue` requests through `checkContinue`, never `request`.
  { expectContinue = false }: { readonly expectContinue?: boolean } = {},
) => {
  const responses = new Map<string, ServerResponse>();
  const record = (request: { readonly url?: string }, res: ServerResponse) =>
    responses.set(request.url ?? "", res);
  fixture.nodeServer.on("request", record);
  fixture.nodeServer.on("checkContinue", record);
  const client: Socket = connect(host.port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    client.once("connect", resolve);
    client.once("error", reject);
  });
  client.pause();
  const head = (line: string, extra = "") =>
    `${line} HTTP/1.1\r\nHost: 127.0.0.1:${host.port}\r\n${extra}\r\n`;
  // Only the shutdown carries the expectation. Node closes a connection after replying to an
  // `Expect: 100-continue` request whose body was never acknowledged, so expecting padding requests
  // would cut the padding short instead of backing the client up.
  const expect100 = expectContinue ? "expect: 100-continue\r\n" : "";
  client.write(
    head("GET /pad").repeat(padCount) +
      head(
        "POST /admin/shutdown",
        `${expect100}x-pe-service-token: ${host.token}\r\ncontent-length: 0\r\n`,
      ),
  );
  // The server has ended the shutdown reply but cannot flush it to the unread socket.
  await vi.waitFor(() => expect(fixture.nodeServer.listening).toBe(false), { timeout: 5_000 });
  const reply = responses.get("/admin/shutdown")!;
  expect(reply.writableEnded).toBe(true);
  expect(reply.writableFinished).toBe(false);
  return client;
};

const shutdownReplyArrivesAfterResume = async (options: { readonly expectContinue: boolean }) => {
  const fixture = slowRoutes();
  await withClaimedHost(fixture, async (host) => {
    const client = await pipelineWhilePaused(fixture, host, options);
    // The listener is already gone while the reply is still unflushed: no 503s, no new peers.
    await expect(
      new Promise((resolve, reject) => {
        const probe = connect(host.port, "127.0.0.1");
        probe.once("connect", () => resolve(probe.destroy()));
        probe.once("error", reject);
      }),
    ).rejects.toThrow();
    let tail = "";
    let bytes = 0;
    let socketError: Error | undefined;
    client.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      tail = (tail + chunk.toString("latin1")).slice(-512);
    });
    client.once("error", (error) => (socketError = error));
    const clientClosed = new Promise<boolean>((resolve) => client.once("close", resolve));
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Teardown has not reached the routes yet: it is waiting on this very reply.
    expect(fixture.order).toEqual([]);
    client.resume();
    expect(await clientClosed).toBe(false);
    expect(socketError).toBeUndefined();
    expect(bytes).toBeGreaterThan(padCount * padBytes);
    expect(tail).toContain('{"shuttingDown":true');
    await fixture.serverClosed;
    // The server closed while the route finalizer was still held open.
    expect(fixture.order).toEqual(["routes-teardown-started", "server-closed"]);
  });
};

test(
  "a shutdown reply stuck behind a backed-up client still arrives, and the port closes at once",
  () => shutdownReplyArrivesAfterResume({ expectContinue: false }),
  20_000,
);

// Node dispatches these through `checkContinue`, which a `request` listener never sees.
test(
  "an Expect: 100-continue shutdown stuck behind a backed-up client still arrives intact",
  () => shutdownReplyArrivesAfterResume({ expectContinue: true }),
  20_000,
);

test("a client that never reads is cut off after the flush timeout instead of stalling teardown", async () => {
  const fixture = slowRoutes();
  await withClaimedHost(fixture, async (host) => {
    const client = await pipelineWhilePaused(fixture, host);
    const startedAt = Date.now();
    client.once("error", () => {});
    // The client stays paused; only the safety timeout can end the wait.
    await fixture.serverClosed;
    client.destroy();
    const waited = Date.now() - startedAt;
    expect(waited).toBeGreaterThan(1_500);
    expect(waited).toBeLessThan(6_000);
    expect(fixture.order).toEqual(["routes-teardown-started", "server-closed"]);
  });
}, 20_000);

test("a request arriving while the routes are still building gets 503 at once instead of hanging", async () => {
  const localAppData = mkdtempSync(join(tmpdir(), "pe-claim-retry-"));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  claim.script = null;
  const fixture = slowRoutes();
  const handle = settleSync(Deferred.make<ServiceHostHandle>());
  const latch = settleSync(Deferred.make<void>());
  const fiber = launchHost(fixture, { handle, latch }, fixture.gatedRoutes as never);
  try {
    // The listener is bound, but the route graph (and so the request handler) is held unbuilt.
    await vi.waitFor(() => expect(fixture.nodeServer.listening).toBe(true), { timeout: 5_000 });
    expect(fixture.nodeServer.listenerCount("request")).toBe(1);
    const startedAt = Date.now();
    const response = await fetch(
      `http://127.0.0.1:${(fixture.nodeServer.address() as AddressInfo).port}/pad`,
      {
        signal: AbortSignal.timeout(3_000),
      },
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("service unavailable");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  } finally {
    fixture.releaseBuild();
    fixture.releaseRoutes();
    await settle(Fiber.interrupt(fiber));
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    rmSync(localAppData, { recursive: true, force: true });
  }
}, 15_000);

test("the teardown tracker adds no request listener to the server", async () => {
  const fixture = slowRoutes();
  const on = vi.spyOn(fixture.nodeServer, "on");
  await withClaimedHost(fixture, async () => {
    // The platform's own 503 fallback and its handler are the only two: any more silences the 503.
    expect(on.mock.calls.filter(([event]) => event === "request")).toHaveLength(2);
    expect(fixture.nodeServer.listenerCount("request")).toBe(2);
  });
}, 15_000);

test("boot-to-listen is the bind time, not the time the route graph finished building", async () => {
  const localAppData = mkdtempSync(join(tmpdir(), "pe-claim-retry-"));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  claim.script = null;
  const fixture = slowRoutes();
  let listenedAtMs = 0;
  fixture.nodeServer.once("listening", () => (listenedAtMs = process.uptime() * 1000));
  const claims: ClaimTelemetry[] = [];
  // effect-edge: island, phase 5
  const handle = Effect.runSync(Deferred.make<ServiceHostHandle>());
  // effect-edge: island, phase 5
  const latch = Effect.runSync(Deferred.make<void>());
  const fiber = launchHost(
    fixture,
    { handle, latch, onBound: (_port, telemetry) => claims.push(telemetry) },
    fixture.gatedRoutes as never,
  );
  try {
    await vi.waitFor(() => expect(fixture.nodeServer.listening).toBe(true), { timeout: 5_000 });
    // Hold the route build open well past the bind, then let the claim proceed.
    await new Promise((resolve) => setTimeout(resolve, 150));
    fixture.releaseBuild();
    // effect-edge: island, phase 5
    await Effect.runPromise(Deferred.await(handle));
    await vi.waitFor(() => expect(claims).toHaveLength(1), { timeout: 5_000 });
    expect(claims[0]!.bootToListenMs).toBeGreaterThanOrEqual(Math.floor(listenedAtMs) - 1);
    expect(claims[0]!.bootToListenMs).toBeLessThan(listenedAtMs + 100);
  } finally {
    fixture.releaseBuild();
    fixture.releaseRoutes();
    // effect-edge: island, phase 5
    await Effect.runPromise(Fiber.interrupt(fiber));
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    rmSync(localAppData, { recursive: true, force: true });
  }
}, 15_000);
