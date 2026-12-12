import { serviceHeaders } from "./callers.ts";
import { Deferred, Effect, Layer, Fiber } from "effect";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { HttpRouter } from "effect/http";
import { createServer } from "node:http";
import { once } from "node:events";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { expect, test } from "vite-plus/test";
import { coreRequestIdentityMiddleware, hostStatusRoute } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { HostLifecycle } from "../src/host-lifecycle.ts";
import { sourceHostServiceName } from "@pe/host-contracts/node/service-identity";

test("real loopback HTTP refuses a foreign checkout before routing", async () => {
  const config = resolveDesktopHostConfig();
  const server = createServer();
  const port = () => (server.address() as { port: number }).port;
  const routes = hostStatusRoute.pipe(
    Layer.provide(coreRequestIdentityMiddleware(port, config, false, Effect.succeed(undefined))),
  );
  // effect-edge: island, phase 5
  const latch = Effect.runSync(Deferred.make<void>());
  // effect-edge: island, phase 5
  const handle = Effect.runSync(Deferred.make<ServiceHostHandle>());
  const services = Layer.mergeAll(
    NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 }),
    desktopHostLayer(config, { ports: { principalVerifier: { port } } }),
    Layer.succeed(HostLifecycle, { latch, handle, requestShutdown: () => {} }),
    NodeServices.layer,
  );
  // effect-edge: island, phase 5
  const fiber = Effect.runFork(
    Layer.launch(HttpRouter.serve(routes).pipe(Layer.provide(services))),
  );
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${port()}`;
    const own = await fetch(`${base}/host/status`, {
      headers: serviceHeaders(),
    });
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({
      serviceName: config.serviceName,
      runtimeMatch: "disconnected",
    });
    const foreign = sourceHostServiceName("C:/checkout-B");
    const wrong = await fetch(`${base}/host/status`, {
      headers: { [HOST_RUNTIME_SERVICE_HEADER]: foreign },
    });
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toMatchObject({ refusal: { code: "runtime.owner-mismatch" } });
  } finally {
    server.closeAllConnections();
    // effect-edge: island, phase 5
    await Effect.runPromise(Fiber.interrupt(fiber));
  }
}, 10_000);
