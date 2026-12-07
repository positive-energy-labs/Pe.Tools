import { serviceHeaders } from "./callers.ts";
import { Effect, Layer, Fiber } from "effect";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { HttpRouter } from "effect/http";
import { createServer } from "node:http";
import { once } from "node:events";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { expect, test } from "vite-plus/test";
import { RevitBridgeDetached } from "../src/bridge.ts";
import { requestIdentityLayer } from "../src/request-identity.ts";
import { hostStatusRoute } from "../src/app.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { sourceHostServiceName } from "@pe/host-contracts/service-identity";

test("real loopback HTTP refuses a foreign checkout before routing", async () => {
  const server = createServer();
  const port = () => (server.address() as { port: number }).port;
  const routes = Layer.mergeAll(
    hostStatusRoute,
    requestIdentityLayer({
      port,
      frontendOrigin: Effect.succeed(undefined),
      share: {
        read: async () => {
          throw Error("No share in this loopback proof");
        },
        observe: () => {},
      },
    }),
  );
  // effect-edge: island, phase 5
  const fiber = Effect.runFork(
    Layer.launch(
      HttpRouter.serve(routes).pipe(
        Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 })),
        Layer.provide(RevitBridgeDetached()),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${port()}`;
    const own = await fetch(`${base}/host/status`, {
      headers: serviceHeaders(),
    });
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({
      serviceName: hostOwnership.serviceName,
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
