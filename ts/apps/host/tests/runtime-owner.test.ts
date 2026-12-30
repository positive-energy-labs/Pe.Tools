import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Deferred, Effect, Exit, Layer, Scope } from "effect";
import { HttpRouter } from "effect/http";
import { createServer } from "node:http";
import type { ServiceHostHandle } from "@positive-energy/revit-client/pe-service-host";
import { serviceHeaders } from "./callers.ts";

import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { LastPerson } from "@pe/host-contracts/agent";
import { hostServiceName } from "@pe/runtime/runtime-owner";
import { expect, test } from "vite-plus/test";
import { coreRequestIdentityMiddleware, hostStatusRoute } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { HostLifecycle } from "../src/host-lifecycle.ts";
import { ReceiptExport } from "../src/receipt-export.ts";

test("real loopback HTTP refuses a foreign checkout before routing", async () => {
  const config = resolveDesktopHostConfig();
  const server = createServer();
  const port = () => (server.address() as { port: number }).port;
  const routes = hostStatusRoute.pipe(
    Layer.provide(coreRequestIdentityMiddleware(port, config, Effect.succeed(undefined))),
  );
  // effect-edge: island, phase 5
  const handle = Effect.runSync(Deferred.make<ServiceHostHandle>());
  const core = desktopHostLayer(config, { ports: { principalVerifier: { port } } });
  const services = Layer.mergeAll(
    NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 }),
    core,
    ReceiptExport.layer({ host: null, web: null }).pipe(Layer.provide(core)),
    Layer.succeed(HostLifecycle, { handle, requestShutdown: () => {} }),
    NodeServices.layer,
    Layer.succeed(LastPerson, { read: Effect.succeedNone, first: Effect.succeedNone }),
  );
  const scope = Scope.makeUnsafe();
  try {
    // effect-edge: island, phase 5
    await Effect.runPromise(
      Layer.buildWithScope(HttpRouter.serve(routes).pipe(Layer.provide(services)), scope),
    );
    const base = `http://127.0.0.1:${port()}`;
    const own = await fetch(`${base}/host/status`, {
      headers: serviceHeaders(),
    });
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({
      serviceName: config.serviceName,
      runtimeMatch: "disconnected",
    });
    const foreign = hostServiceName("dev", "C:/checkout-B");
    const wrong = await fetch(`${base}/host/status`, {
      headers: { [HOST_RUNTIME_SERVICE_HEADER]: foreign },
    });
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toMatchObject({ refusal: { code: "runtime.owner-mismatch" } });
  } finally {
    server.closeAllConnections();
    // effect-edge: island, phase 5
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
}, 10_000);
