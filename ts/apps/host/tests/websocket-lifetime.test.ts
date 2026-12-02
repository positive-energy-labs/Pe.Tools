import { once } from "node:events";
import { createServer, request } from "node:http";
import type { Duplex } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { NodeHttpServer, NodeSocket } from "@effect/platform-node";
import { Deferred, Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { connectCdp } from "@pe/browser";
import { observedNodeWebSocket } from "@pe/runtime/node-websocket";
import { expect, test, vi } from "vite-plus/test";
import { connectT3 } from "../src/engine/rpc.ts";
import { settle } from "./effect-test.ts";

async function holdHandshake() {
  const server = createServer((_request, response) => response.end("still serving"));
  let peerSocket: Duplex | undefined;
  const upgraded = new Promise<void>((resolve) =>
    server.once("upgrade", (_request, socket) => {
      peerSocket = socket;
      socket.on("error", () => {});
      resolve();
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing loopback address");
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    peer: origin.replace("http:", "ws:"),
    upgraded,
    close: async () => {
      peerSocket?.destroy();
      await server[Symbol.asyncDispose]();
    },
  };
}

const attempts = [1, 2, 3, 4];

test.each(attempts)(
  "T3 RPC cancellation %i survives with a single socket error listener",
  async () => {
    const fixture = await holdHandshake();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const close = vi.spyOn(NodeSocket.NodeWS.WebSocket.prototype, "close");
    try {
      await settle(
        Effect.scoped(
          Effect.gen(function* () {
            yield* connectT3({
              origin: fixture.origin,
              bearer: readCredential("fixture:websocket-lifetime.test:0", () => "fixture-token"),
            });
            // Close the owning scope only after the remote endpoint saw an upgrade request.
            yield* Effect.promise(() => fixture.upgraded);
          }),
        ),
      );
      await setImmediate();
      expect(close.mock.contexts).toHaveLength(1);
      const socket = close.mock.contexts[0];
      if (!(socket instanceof NodeSocket.NodeWS.WebSocket)) throw Error("Expected the RPC socket");
      expect(socket.listenerCount("error")).toBe(1);
      expect(warn).toHaveBeenCalledWith("WebSocket connection failed", {
        socket: "T3 engine RPC",
        peer: fixture.peer,
        error: "WebSocket was closed before the connection was established",
      });
      expect(await (await fetch(fixture.origin)).text()).toBe("still serving");
    } finally {
      close.mockRestore();
      warn.mockRestore();
      await fixture.close();
    }
  },
);

test.each(
  ["browser", "page"].flatMap((role) => attempts.map((attempt) => [role, attempt] as const)),
)("%s CDP pre-handshake cancellation %i survives and logs", async (target) => {
  const fixture = await holdHandshake();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const cancel = new AbortController();
  try {
    const connected = connectCdp(`${fixture.peer}/devtools/${target}/fixture`, {
      signal: cancel.signal,
    });
    const rejected = expect(connected).rejects.toMatchObject({ code: "Aborted" });
    await fixture.upgraded;
    cancel.abort();
    await rejected;
    await setImmediate();
    expect(warn).toHaveBeenCalledWith("WebSocket connection failed", {
      socket: target === "page" ? "Page CDP" : "Browser CDP",
      peer: fixture.peer,
      error: "WebSocket was closed before the connection was established",
    });
    expect(await (await fetch(fixture.origin)).text()).toBe("still serving");
  } finally {
    cancel.abort();
    warn.mockRestore();
    await fixture.close();
  }
});

test("the incoming Revit bridge client can disconnect before the host sends a handshake", async () => {
  const server = createServer();
  let peer: Duplex | undefined;
  server.on("upgrade", (_request, socket) => {
    peer = socket;
    socket.once("end", () => socket.destroy());
    socket.resume();
  });
  const handled = Deferred.makeUnsafe<void>();
  const routes = Layer.merge(
    HttpRouter.add("GET", "/api/bridge", (req) =>
      Effect.gen(function* () {
        const socket = yield* req.upgrade;
        yield* Deferred.succeed(handled, undefined);
        // Force the remote client to close after the upgrade request reaches the host but
        // before the platform accepts it and creates a WebSocket.
        yield* Effect.never;
        yield* socket.reader;
        return HttpServerResponse.empty();
      }),
    ),
    HttpRouter.add("GET", "/health", () =>
      Effect.succeed(HttpServerResponse.text("still serving")),
    ),
  );
  await settle(
    Effect.scoped(
      Effect.gen(function* () {
        const listening = once(server, "listening");
        yield* Layer.launch(
          HttpRouter.serve(routes).pipe(
            Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 })),
          ),
        ).pipe(Effect.forkScoped);
        yield* Effect.addFinalizer(() => Effect.sync(() => void peer?.destroy()));
        yield* Effect.promise(() => listening);
        const address = server.address();
        if (!address || typeof address === "string") throw Error("Missing loopback address");
        const origin = `http://127.0.0.1:${address.port}`;
        const client = request(`${origin}/api/bridge`, {
          headers: {
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          },
        });
        client.on("error", () => {});
        yield* Effect.addFinalizer(() => Effect.sync(() => void client.destroy()));
        client.end();
        yield* Deferred.await(handled);
        const closed = once(client, "close").catch(() => {});
        client.destroy();
        yield* Effect.promise(() => closed);
        expect(yield* Effect.tryPromise(async () => (await fetch(`${origin}/health`)).text())).toBe(
          "still serving",
        );
      }),
    ),
  );
});

test("an accepted bridge transport can report an error without a protocol reader", async () => {
  const server = new NodeSocket.NodeWS.WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    WebSocket: observedNodeWebSocket("Revit bridge", "127.0.0.1"),
  });
  let client: InstanceType<typeof NodeSocket.NodeWS.WebSocket> | undefined;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing loopback address");
    const connection = once(server, "connection");
    client = new NodeSocket.NodeWS.WebSocket(`ws://127.0.0.1:${address.port}`);
    client.on("error", () => {});
    await connection;
    const accepted = server.clients.values().next().value;
    if (!accepted) throw Error("The fixture peer did not connect");
    accepted.emit("error", Error("fixture read failed"));
    expect(warn).toHaveBeenCalledWith("WebSocket connection failed", {
      socket: "Revit bridge",
      peer: "127.0.0.1",
      error: "fixture read failed",
    });
  } finally {
    warn.mockRestore();
    client?.terminate();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
import { readCredential } from "@pe/host-contracts/credential-read";
