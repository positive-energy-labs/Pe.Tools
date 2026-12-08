import { findCredential, reveal } from "@pe/host-contracts/credential-read";
import { serviceHeaders } from "./callers.ts";
import { createServer, request } from "node:http";
import { Deferred, Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { NodeHttpServer } from "@effect/platform-node";
import { expect, test } from "vite-plus/test";
import { effectTest } from "./effect-test.ts";
import { requestIdentityLayer } from "../src/request-identity.ts";
import { browserProxyMarker } from "../src/chat-browser-proxy.ts";
import { invocationContext } from "@pe/runtime/context";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { mintContext as registeredMintContext, retireContext } from "../src/control.ts";
function retireContextFromHeader(header: string) {
  const token = findCredential(header);
  if (token) retireContext(token);
}
const mintContext = (...args: Parameters<typeof registeredMintContext>) =>
  reveal(registeredMintContext(...args));
import { admitNativeCaller } from "../src/native-read-policy.ts";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { hostOwnership } from "../src/host-ownership.ts";

test("the running web build gates browser POSTs and is announced on admitted responses", async () => {
  const host = "127.0.0.1:5274";
  const origin = `http://${host}`;
  const identity = requestIdentityLayer({
    port: () => 5274,
    frontendOrigin: Effect.succeed(undefined),
    webBuild: "current",
    share: {
      read: async () => {
        throw Error("local requests never read sharing");
      },
      observe: () => {},
    },
  });
  const web = HttpRouter.toWebHandler(
    Layer.mergeAll(
      HttpRouter.add("GET", "/", HttpServerResponse.html("Pe.Tools")),
      HttpRouter.add("POST", "/test", HttpServerResponse.text("accepted")),
    ).pipe(Layer.provide(identity)),
  );
  try {
    const navigation = await web.handler(
      new Request(origin, {
        headers: {
          host,
          accept: "text/html",
          "sec-fetch-mode": "navigate",
          "sec-fetch-site": "none",
          "x-pe-web-build": "old",
        },
      }),
    );
    expect(navigation.status).toBe(200);
    expect(navigation.headers.get("x-pe-web-build")).toBe("current");
    const cookie = navigation.headers.get("set-cookie")!.split(";")[0]!;
    const post = (build: string) =>
      web.handler(
        new Request(`${origin}/test`, {
          method: "POST",
          headers: {
            host,
            origin,
            cookie,
            referer: origin,
            [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
            "x-pe-web-build": build,
          },
        }),
      );
    const stale = await post("old");
    expect(stale.status).toBe(403);
    expect(stale.headers.get("x-pe-web-build")).toBe("current");
    expect(await stale.json()).toEqual({
      refusal: {
        code: "context.missing",
        detail: "Web bundle build does not match the running host; reload required.",
      },
    });
    const current = await post("current");
    expect(current.status).toBe(200);
    expect(current.headers.get("x-pe-web-build")).toBe("current");
  } finally {
    await web.dispose();
  }
});

effectTest("EventSource query ownership carries its minted human into native admission", () =>
  Effect.gen(function* () {
    const server = createServer();
    yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
    const port = () => (server.address() as import("node:net").AddressInfo).port;
    const identity = requestIdentityLayer({
      port,
      frontendOrigin: Effect.succeed(undefined),
      share: {
        read: async () => {
          throw Error("local requests never read sharing");
        },
        observe: () => {},
      },
    });
    const routes = Layer.mergeAll(
      HttpRouter.add("GET", "/", () => Effect.succeed(HttpServerResponse.html("mint"))),
      HttpRouter.add("GET", "/pe/resources", () =>
        Effect.gen(function* () {
          yield* Effect.yieldNow;
          const result = yield* Effect.result(admitNativeCaller("ducts.tables"));
          return HttpServerResponse.jsonUnsafe(
            result._tag === "Success"
              ? { caller: (yield* RequestIdentity).caller.kind, native: result.success.key }
              : { problem: result.failure.problem },
            { status: result._tag === "Success" ? 200 : 403 },
          );
        }),
      ),
    );
    yield* Layer.build(
      HttpRouter.serve(routes.pipe(Layer.provide(identity))).pipe(
        Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 })),
      ),
    );
    yield* Effect.promise(async () => {
      const base = `http://127.0.0.1:${port()}`;
      const proxyNav = await fetch(base, {
        headers: {
          [browserProxyMarker]: "1",
          accept: "text/html",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      });
      expect(proxyNav.status).toBe(403);
      expect(proxyNav.headers.get("set-cookie")).toBeNull();
      await proxyNav.body?.cancel();
      const preflight = await fetch(base, {
        method: "OPTIONS",
        headers: {
          [browserProxyMarker]: "1",
          origin: "null",
          "access-control-request-method": "GET",
        },
      });
      expect(preflight.status).toBe(403);
      expect(preflight.headers.get("set-cookie")).toBeNull();
      await preflight.body?.cancel();
      const nav = await fetch(base, {
        headers: {
          accept: "text/html",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      });
      const cookie = nav.headers.get("set-cookie")!.split(";")[0]!;
      await nav.body?.cancel();
      const revisit = await fetch(base, {
        headers: {
          cookie,
          accept: "text/html",
          "sec-fetch-site": "none",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      });
      expect(revisit.headers.get("set-cookie")!.split(";")[0]).toBe(cookie);
      await revisit.body?.cancel();
      const headers = { cookie, referer: `${base}/fans`, "sec-fetch-site": "same-origin" };
      const send = async (query: string, extra: Record<string, string> = {}) => {
        const response = await fetch(`${base}/pe/resources${query}`, {
          headers: { ...headers, ...extra },
        });
        return { status: response.status, body: await response.json() };
      };
      const query = `?peRuntimeService=${hostOwnership.serviceName}`;
      expect(await send(query)).toEqual({
        status: 200,
        body: { caller: "human", native: "ducts.tables" },
      });
      expect(
        await send("?peRuntimeService=foreign", {
          [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
        }),
      ).toMatchObject({ status: 403 });
      expect(await send(query, { [HOST_RUNTIME_SERVICE_HEADER]: "foreign" })).toMatchObject({
        status: 403,
      });
      expect(await send("")).toMatchObject({ status: 403 });
      expect(await send(query, { cookie: "" })).toEqual({
        status: 403,
        body: { problem: "context.missing" },
      });
      expect(await send(query, { referer: "" })).toEqual({
        status: 403,
        body: { problem: "context.missing" },
      });
      expect(await send(query, { origin: "http://127.0.0.1:5274" })).toMatchObject({ status: 403 });
    });
  }),
);

/* purge-2 c103cdbc: a cross-site frame's navigation minted a browser context, and nothing refused the framing. */
effectTest(
  "only this origin's own navigation mints a browser context, and a page refuses a foreign frame",
  () =>
    Effect.gen(function* () {
      const server = createServer();
      yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
      const port = () => (server.address() as import("node:net").AddressInfo).port;
      const identity = requestIdentityLayer({
        port,
        frontendOrigin: Effect.succeed(undefined),
        share: {
          read: async () => {
            throw Error("local requests never read sharing");
          },
          observe: () => {},
        },
      });
      const routes = HttpRouter.add("GET", "/", () =>
        Effect.succeed(HttpServerResponse.html("page")),
      );
      yield* Layer.build(
        HttpRouter.serve(routes.pipe(Layer.provide(identity))).pipe(
          Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 })),
        ),
      );
      yield* Effect.promise(async () => {
        const navigate = async (site?: string, dest = "iframe") => {
          const response = await fetch(`http://127.0.0.1:${port()}/`, {
            headers: {
              accept: "text/html",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": dest,
              ...(site ? { "sec-fetch-site": site } : {}),
            },
          });
          await response.body?.cancel();
          return {
            status: response.status,
            minted: response.headers.has("set-cookie"),
            frames: response.headers.get("content-security-policy"),
          };
        };
        const page = { status: 200, frames: "frame-ancestors 'self'" };
        // The re-admission frame, a typed address, and a client that sends no fetch metadata.
        expect(await navigate("same-origin")).toEqual({ ...page, minted: true });
        expect(await navigate("none", "document")).toEqual({ ...page, minted: true });
        expect(await navigate(undefined, "document")).toEqual({ ...page, minted: true });
        // Another site's frame or link still reads the page, as the anonymous caller it arrived as.
        expect(await navigate("cross-site")).toEqual({ ...page, minted: false });
        expect(await navigate("same-site")).toEqual({ ...page, minted: false });
        expect(await navigate("cross-site", "document")).toEqual({ ...page, minted: false });
      });
    }),
);

const turns = () =>
  Effect.promise(async () => {
    for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  });

const fiberRequests = [
  ...["{}", '{"key":"host.status"}', '{"key":"revit.detail.space-scene"}'].map((body) => ({
    path: "/call" as const,
    method: "POST" as const,
    body,
  })),
  { path: "/actions", method: "GET" as const, body: undefined },
  { path: "/actions/cancel", method: "POST" as const, body: "{}" },
  { path: "/actions/blobs", method: "POST" as const, body: "{}" },
] as const;
effectTest(
  "a real socket close interrupts each fiber-owned request handler after the body has completed",
  () =>
    Effect.forEach(fiberRequests, ({ path, method, body }) =>
      Effect.gen(function* () {
        const server = createServer();
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let interrupted = false;
        let inheritedCarrier = false;
        const token = mintContext({ kind: "human", via: "cli" });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            retireContextFromHeader(token);
            server.closeAllConnections();
          }),
        );
        const port = () => (server.address() as import("node:net").AddressInfo).port;
        const identity = requestIdentityLayer({
          port,
          frontendOrigin: Effect.succeed(undefined),
          share: {
            read: async () => ({
              allowRemoteAdministration: false,
              desired: "off",
              state: "off",
              url: null,
              refusal: null,
              callers: [],
              refused: [],
            }),
            observe: () => {},
          },
        });
        const route = HttpRouter.add(method, path, (req) =>
          Effect.gen(function* () {
            if (body !== undefined) yield* req.json;
            const admitted = yield* RequestIdentity;
            expect(admitted.caller.kind).toBe("human");
            inheritedCarrier = invocationContext() !== undefined;
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  interrupted = true;
                }),
              ),
            );
            return HttpServerResponse.empty();
          }),
        );
        yield* Layer.build(
          HttpRouter.serve(route.pipe(Layer.provide(identity))).pipe(
            Layer.provide(
              NodeHttpServer.layer(() => server, {
                host: "127.0.0.1",
                port: 0,
                disablePreemptiveShutdown: true,
              }),
            ),
          ),
        );
        const outgoing = request(`http://127.0.0.1:${port()}${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            [HOST_CONTEXT_HEADER]: token,
            ...serviceHeaders(),
          },
        });
        outgoing.on("error", () => {});
        outgoing.end(body);
        yield* Deferred.await(entered);
        yield* turns();
        expect(interrupted).toBe(false); // A completed POST body must not cancel its reader.
        outgoing.destroy();
        yield* turns();
        yield* Deferred.succeed(release, undefined); // Also cleans up the deliberately broken baseline.
        expect(interrupted).toBe(true);
        expect(inheritedCarrier).toBe(false);
      }),
    ),
);

effectTest("admitted request identity is immutable and independent across suspended fibers", () =>
  Effect.gen(function* () {
    const one = admittedRequestIdentity({ kind: "anonymous" }, { bridgeSessionId: "one" });
    const two = admittedRequestIdentity({ kind: "anonymous" }, { bridgeSessionId: "two" });
    const read = Effect.gen(function* () {
      yield* Effect.yieldNow;
      return (yield* RequestIdentity).scope.bridgeSessionId;
    });
    expect(
      yield* Effect.all(
        [
          read.pipe(Effect.provideService(RequestIdentity, one)),
          read.pipe(Effect.provideService(RequestIdentity, two)),
        ],
        { concurrency: "unbounded" },
      ),
    ).toEqual(["one", "two"]);
    expect(Object.isFrozen(one.scope)).toBe(true);
    expect(Object.isFrozen(one.ownership.policy)).toBe(true);
  }),
);
