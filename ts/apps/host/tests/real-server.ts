import { testInputContext } from "./effect-test.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as waitForIo } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Layer } from "effect";
import { NodeHttpClient, NodeHttpServer } from "@effect/platform-node";
import { HttpRouter } from "effect/http";
import { productPathNames } from "@pe/host-contracts/contracts";
import { hostContextTokenPath } from "@pe/host-contracts/service-identity";
import type { ServiceHostHandle } from "@pe/host-contracts/pe-service-host";
import { readServiceFile } from "@pe/host-contracts/pe-service";
import { nativeReadRoot, makeHttpLive } from "../src/app.ts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { hostOwnership } from "../src/host-ownership.ts";
import { requestIdentityLayer, type IdentityOptions } from "../src/request-identity.ts";
import { SdkBridgeDiscovery } from "../src/sdk-bridge-discovery.ts";
import { admittedRequestIdentity, RequestIdentity } from "@pe/host-internal/request-identity";
import type { Caller } from "@pe/host-contracts/agent";
import { TestClock } from "effect/testing";

/**
 * Doors driven the way a caller reaches them: a real Node server behind the real identity
 * middleware, so the body arrives on a socket callback outside the request's AsyncLocalStorage.
 * `toWebHandler` under `withInvocationContext` cannot show a caller lost after a body read.
 */
export async function serveRoutes<E, R>(
  routes: Layer.Layer<never, E, R>,
  bridge: RevitBridge["Service"],
  driver?: Parameters<typeof nativeReadRoot>[0],
  admittedCaller?: Caller,
  resolvePeaBearer?: IdentityOptions["resolvePeaBearer"],
) {
  const nodeServer = createServer();
  const port = () => {
    const address = nodeServer.address();
    return address && typeof address !== "string" ? address.port : 0;
  };
  // effect-edge: island, phase 5
  const latch = Effect.runSync(Deferred.make<void>());
  const served = HttpRouter.serve(
    Layer.mergeAll(
      admittedCaller
        ? HttpRouter.middleware<{
            provides: import("@pe/host-internal/request-contracts").RequestIdentity;
          }>()(
            (handler) =>
              Effect.provideService(
                handler,
                RequestIdentity,
                admittedRequestIdentity(admittedCaller, {}),
              ),
            { global: true },
          )
        : requestIdentityLayer({
            port,
            frontendOrigin: Effect.succeed(undefined),
            resolvePeaBearer,
          }),
      routes,
    ).pipe(nativeReadRoot(driver)),
    { disableLogger: true },
  ).pipe(
    Layer.provide(Layer.succeed(RevitBridge, bridge)),
    Layer.provide(NodeHttpClient.layerUndici),
    Layer.provide(NodeHttpServer.layer(() => nodeServer, { host: "127.0.0.1", port: 0 })),
  );
  // effect-edge: island, phase 5
  const done = Effect.runPromise(
    Effect.raceFirst(Layer.launch(served), Deferred.await(latch)) as Effect.Effect<unknown>,
  );
  for (let i = 0; !port() && i < 200; i++) await new Promise((r) => setTimeout(r, 25));
  return {
    base: `http://127.0.0.1:${port()}`,
    async close() {
      // effect-edge: island, phase 5
      Effect.runSync(Deferred.succeed(latch, undefined));
      await done.catch(() => {});
    },
  };
}

/**
 * The whole host (`makeHttpLive`) on isolated state and product homes. `terminal` is the human/cli
 * context the host writes beside its receipt, as the owner's own `pea` reads it.
 */
export async function bootHost(
  options: Pick<
    Partial<import("../src/app.ts").HttpLiveOptions>,
    | "inputs"
    | "reads"
    | "webRoot"
    | "revitCompositionFactory"
    | "capabilities"
    | "routeRegistrations"
    | "resolvePeaBearer"
  > & {
    clock?: number;
    productHome?: null;
    sdkBridgeDiscovery?: typeof SdkBridgeDiscovery.Service;
  } = {},
) {
  const base = process.env.PE_TEST_HOME_ROOT ?? tmpdir();
  const localAppData = mkdtempSync(join(base, "pe-host-real-"));
  const home = mkdtempSync(join(base, "pe-host-real-home-"));
  const webDir = mkdtempSync(join(base, "pe-host-real-web-"));
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>pe-spa</title>");
  mkdirSync(join(home, productPathNames.pagesDirectoryName, "carriage"), { recursive: true });
  writeFileSync(
    join(home, productPathNames.pagesDirectoryName, "carriage", "index.html"),
    '<!doctype html><title>carriage</title><script type="application/json" id="pe-agent">{"carriage":"caller carriage: n"}</script>',
  );
  const prior = {
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    [productPathNames.productHomeVariable]: process.env[productPathNames.productHomeVariable],
  };
  process.env.LOCALAPPDATA = localAppData;
  if (options.productHome === null) delete process.env[productPathNames.productHomeVariable];
  else process.env[productPathNames.productHomeVariable] = home;
  // effect-edge: island, phase 5
  const latch = Effect.runSync(Deferred.make<void>());
  // effect-edge: island, phase 5
  const done = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* Deferred.make<ServiceHostHandle>();
        const HttpLive = makeHttpLive({
          inputs: options.inputs ?? testInputContext(),
          reads: options.reads,
          revitCompositionFactory: options.revitCompositionFactory,
          capabilities: options.capabilities ?? { revit: true },
          routeRegistrations: options.routeRegistrations,
          resolvePeaBearer: options.resolvePeaBearer,
          port: 0,
          lifecycle: { latch, handle },
          webRoot: options.webRoot === undefined ? webDir : options.webRoot,
        }).pipe(
          Layer.provide(ActionJournalService.live(null)),
          Layer.provide(
            options.sdkBridgeDiscovery === undefined
              ? Layer.empty
              : Layer.succeed(SdkBridgeDiscovery, options.sdkBridgeDiscovery),
          ),
          Layer.provide(
            options.clock === undefined
              ? Layer.empty
              : Layer.effectDiscard(TestClock.setTime(options.clock)).pipe(
                  Layer.provideMerge(TestClock.layer()),
                ),
          ),
        );
        yield* Effect.raceFirst(Layer.launch(HttpLive), Deferred.await(latch));
      }),
    ),
  );
  const appBase = hostOwnership.rootPath;
  let file = await readServiceFile(appBase, hostOwnership.serviceName);
  for (let i = 0; !file && i < 200; i++) {
    await waitForIo(50);
    file = await readServiceFile(appBase, hostOwnership.serviceName);
  }
  // The claim holder writes its terminal context right after the service file appears.
  for (
    let i = 0;
    !existsSync(hostContextTokenPath(hostOwnership.rootPath, hostOwnership.serviceName)) && i < 200;
    i++
  )
    await waitForIo(10);
  return {
    base: `http://127.0.0.1:${file!.port}`,
    /** The product home (its `Pages` root) and the served web root, for a test's own files. */
    home,
    webDir,
    terminal: readFileSync(
      hostContextTokenPath(hostOwnership.rootPath, hostOwnership.serviceName),
      "utf8",
    ),
    async close() {
      // effect-edge: island, phase 5
      Effect.runSync(Deferred.succeed(latch, undefined));
      await done.catch(() => {});
      for (const [name, value] of Object.entries(prior))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      for (const dir of [localAppData, home, webDir])
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}
