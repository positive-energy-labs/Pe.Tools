import { reveal } from "@pe/host-contracts/credential-read";
import { effectTest, testInputContext } from "./effect-test.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Exit, Fiber, Layer, Cause } from "effect";
import { HttpServer } from "effect/http";
import { NetAddress } from "effect/net";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, test, vi, type MockInstance } from "vite-plus/test";
import type { ServiceHostHandle } from "@pe/host-contracts/pe-service-host";
import { makeHttpLive } from "../src/app.ts";
import { RevitBridgeLive } from "../src/bridge.ts";
import { HostLifecycle, ServiceFileLive } from "../src/host-lifecycle.ts";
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

const fakeHandle = {
  serviceFile: { pid: process.pid, port: 1 },
  release: async () => {},
} as unknown as ServiceHostHandle;
const scripted = (results: readonly ClaimResult[]) => {
  claim.calls = 0;
  claim.script = async () => results[Math.min(claim.calls - 1, results.length - 1)]!;
};
const refusal = (reason: string): ClaimResult => ({ claimed: false, reason });
const claimed: ClaimResult = { claimed: true, handle: fakeHandle } as ClaimResult;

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
const buildServiceFile = Effect.gen(function* () {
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
        Layer.provide(Layer.succeed(HostLifecycle, { handle, latch })),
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
        const { handle, built } = yield* buildServiceFile;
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

  effectTest(`${lane} lane gives up after the retry budget and logs the refusal before dying`, () =>
    Effect.gen(function* () {
      Object.assign(hostOwnership, { lane });
      scripted([refusal(unverified)]);
      const { built } = yield* buildServiceFile;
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
      const { handle, built } = yield* buildServiceFile;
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
const slowRoutes = () => {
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
  const routes = Layer.effectDiscard(
    Effect.addFinalizer(() =>
      Effect.promise(async () => {
        order.push("routes-teardown-started");
        await routesMayEnd;
        order.push("routes-teardown-finished");
      }),
    ),
  );
  return { nodeServer, serverClosed, routes, order, releaseRoutes };
};

const launchHost = (fixture: ReturnType<typeof slowRoutes>, lifecycle: HostLifecycle["Service"]) =>
  // effect-edge: island, phase 5
  Effect.runFork(
    // The launch root's shape: the shutdown latch ends the launch, which unwinds the scope.
    Effect.raceFirst(
      Layer.launch(
        makeHttpLive({
          inputs: testInputContext(),
          capabilities: { revit: true },
          revitCompositionFactory: () =>
            ({ provider: RevitBridgeLive, routes: fixture.routes }) as never,
          lifecycle,
          nodeServer: fixture.nodeServer,
          port: 0,
          webRoot: null,
        }).pipe(Layer.provide(ActionJournalService.live(null))),
      ),
      Deferred.await(lifecycle.latch),
    ),
  );

test("a failed claim closes the listener before a slow route finalizer finishes", async () => {
  Object.assign(hostOwnership, { lane: "installed" });
  scripted([refusal(policyRefusal)]);
  const fixture = slowRoutes();
  // effect-edge: island, phase 5
  const handle = Effect.runSync(Deferred.make<ServiceHostHandle>());
  // effect-edge: island, phase 5
  const latch = Effect.runSync(Deferred.make<void>());
  const fiber = launchHost(fixture, { handle, latch });
  try {
    await fixture.serverClosed;
    expect(fixture.nodeServer.listening).toBe(false);
    // While the route finalizer is still running the port is closed, never a 503 fallback.
    expect(fixture.order).toEqual(["routes-teardown-started", "server-closed"]);
    expect(loggedLines(error)).toEqual([`pe-host service claim refused: ${policyRefusal}`]);
  } finally {
    fixture.releaseRoutes();
    // effect-edge: island, phase 5
    await Effect.runPromise(Fiber.await(fiber));
  }
  expect(fixture.order).toEqual([
    "routes-teardown-started",
    "server-closed",
    "routes-teardown-finished",
  ]);
}, 15_000);

test("graceful shutdown answers 200 and closes the listener before a slow route finalizer finishes", async () => {
  const localAppData = mkdtempSync(join(tmpdir(), "pe-claim-retry-"));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  claim.script = null; // the real SDK claim issues the token the shutdown route checks
  const fixture = slowRoutes();
  // effect-edge: island, phase 5
  const handle = Effect.runSync(Deferred.make<ServiceHostHandle>());
  // effect-edge: island, phase 5
  const latch = Effect.runSync(Deferred.make<void>());
  const fiber = launchHost(fixture, { handle, latch });
  try {
    // effect-edge: island, phase 5
    const acquired = await Effect.runPromise(Deferred.await(handle));
    const base = `http://127.0.0.1:${acquired.serviceFile.port}`;
    const shutdown = await fetch(`${base}/admin/shutdown`, {
      method: "POST",
      headers: { "x-pe-service-token": reveal(acquired.serviceFile.token) },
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
  } finally {
    fixture.releaseRoutes();
    // effect-edge: island, phase 5
    await Effect.runPromise(Fiber.interrupt(fiber));
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    rmSync(localAppData, { recursive: true, force: true });
  }
}, 15_000);
