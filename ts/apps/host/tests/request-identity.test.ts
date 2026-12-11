import { findCredential, reveal } from "@pe/host-contracts/credential-read";
import { serviceHeaders } from "./callers.ts";
import { createServer, request } from "node:http";
import { Deferred, Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { NodeHttpServer } from "@effect/platform-node";
import { expect, test } from "vite-plus/test";
import { effectTest } from "./effect-test.ts";
import { readRequestIdentity, requestIdentityLayer } from "../src/request-identity.ts";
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

effectTest("the running web build gates browser POSTs and is announced on admitted responses", () =>
  Effect.gen(function* () {
    const server = createServer();
    yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
    const port = () => (server.address() as import("node:net").AddressInfo).port;
    const identity = requestIdentityLayer({
      port,
      frontendOrigin: Effect.succeed(undefined),
      webBuild: "current",
    });
    const routes = Layer.mergeAll(
      HttpRouter.add("GET", "/", HttpServerResponse.html("Pe.Tools")),
      HttpRouter.add("POST", "/test", HttpServerResponse.text("accepted")),
    );
    yield* Layer.build(
      HttpRouter.serve(routes.pipe(Layer.provide(identity))).pipe(
        Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 })),
      ),
    );
    yield* Effect.promise(async () => {
      const origin = `http://127.0.0.1:${port()}`;
      const navigation = await fetch(origin, {
        headers: {
          accept: "text/html",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          "sec-fetch-site": "none",
          "x-pe-web-build": "old",
        },
      });
      expect(navigation.status).toBe(200);
      expect(navigation.headers.get("x-pe-web-build")).toBe("current");
      const cookie = navigation.headers.get("set-cookie")!.split(";")[0]!;
      await navigation.body?.cancel();
      const post = (build: string) =>
        fetch(`${origin}/test`, {
          method: "POST",
          headers: {
            origin,
            cookie,
            referer: origin,
            [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
            "x-pe-web-build": build,
          },
        });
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
    });
  }),
);

effectTest("EventSource query ownership carries its minted human into native admission", () =>
  Effect.gen(function* () {
    const server = createServer();
    yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
    const port = () => (server.address() as import("node:net").AddressInfo).port;
    const identity = requestIdentityLayer({
      port,
      frontendOrigin: Effect.succeed(undefined),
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

test("L3: missing peer remoteAddress fails closed and is never treated as loopback", async () => {
  const result = await readRequestIdentity(
    { host: "127.0.0.1:5180" },
    "/host/status",
    { port: () => 5180, frontendOrigin: undefined },
    "GET",
    false,
    undefined,
  );
  expect(result).toMatchObject({
    refusal: { code: "identity.host" },
  });
});

const T3_PORT = 5180;
const loopback = { host: `127.0.0.1:${T3_PORT}` };
/** Admission behind a T3 server whose verdict and bearer table the test names. */
const behindT3 = (
  auth: import("../src/request-identity.ts").T3PluginAuthResult,
  bearers: Record<string, import("@pe/host-contracts/agent").Caller> = {},
) => ({
  port: () => T3_PORT,
  frontendOrigin: undefined,
  authenticateRequest: async () => auth,
  resolvePeaBearer: async (bearer: string) => bearers[bearer],
});
const admit = (
  headers: Record<string, string>,
  path: string,
  options: ReturnType<typeof behindT3>,
  method = "GET",
  peer = "127.0.0.1",
) =>
  readRequestIdentity(
    headers,
    path,
    options,
    method,
    false,
    peer,
    {} as import("node:http").IncomingMessage,
  );

test("a T3 thread bearer is Pea on the loopback only, and carries the engine's call name", async () => {
  const pea = {
    kind: "pea" as const,
    context: "t3:T:R1",
    thread: "T",
    run: { thread: "T", turn: "R1" },
    root: { thread: "T", turn: "R1" },
  };
  const options = behindT3({ kind: "absent" }, { live: pea });
  const bearer = { ...loopback, authorization: "Bearer live" };
  expect(await admit(bearer, "/pe/mcp", options, "POST")).toMatchObject({
    principal: { kind: "local" },
    caller: pea,
    headers: { authorization: "Bearer live" },
  });
  expect(
    await admit({ ...bearer, "x-pe-engine-call": "toolu_9" }, "/pe/mcp", options, "POST"),
  ).toMatchObject({
    caller: { run: { thread: "T", turn: "R1", engineCallId: "toolu_9" } },
    headers: { "x-pe-engine-call": "toolu_9" },
  });
  // Refused: unknown to T3, forwarded, off the loopback, from a browser, under another Host name.
  for (const [why, headers, peer, code] of [
    ["unknown", { ...loopback, authorization: "Bearer forged" }, "127.0.0.1", "context.unknown"],
    ["forwarded", { ...bearer, "x-forwarded-for": "1.2.3.4" }, "127.0.0.1", "identity.local-only"],
    [
      "tailscale serve",
      { ...bearer, "tailscale-user-login": "x" },
      "127.0.0.1",
      "identity.local-only",
    ],
    ["network peer", bearer, "100.64.0.5", "identity.local-only"],
    ["localhost", { ...bearer, host: `localhost:${T3_PORT}` }, "127.0.0.1", "identity.local-only"],
    [
      "browser",
      { ...bearer, origin: `http://127.0.0.1:${T3_PORT}` },
      "127.0.0.1",
      "context.unknown",
    ],
  ] as const) {
    const result = await admit(headers, "/pe/mcp", options, "POST", peer);
    expect(result, why).toMatchObject({ refusal: { code } });
  }
  expect(
    await admit({ ...loopback, authorization: "Bearer forged" }, "/pe/mcp", options, "POST"),
  ).toMatchObject({ status: 401 });
});

test("roles: guest and rejected are refused, a client reads only, the local person and an owner act", async () => {
  const write = ["/actions", "POST"] as const;
  // A client reads and is never handed a caller context or Pe's browser write cookie.
  const client = behindT3({ kind: "authenticated", role: "client" });
  const remote = { host: "pe.example", "x-forwarded-for": "100.64.0.5" };
  const navigation = {
    accept: "text/html",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": "none",
  };
  const read = await admit({ ...remote, ...navigation }, "/fans", client);
  expect(read).toMatchObject({ caller: { kind: "anonymous" } });
  expect(read).not.toHaveProperty("setCookie");
  expect(await admit(remote, write[0], client, write[1])).toMatchObject({
    refusal: { code: "context.missing" },
  });
  expect(await admit(remote, "/pe/mcp", client, "POST")).toMatchObject({
    refusal: { code: "identity.host" },
  });
  // A guest, or a credential T3 rejected, is refused even on the loopback.
  for (const auth of [{ kind: "authenticated", role: "guest" }, { kind: "rejected" }] as const) {
    expect(await admit(loopback, "/pe/features", behindT3(auth))).toMatchObject({
      refusal: { code: "identity.host" },
    });
    expect(await admit(remote, "/pe/features", behindT3(auth))).toMatchObject({
      refusal: { code: "identity.host" },
    });
  }
  // A remote owner session holds Pe's browser write context; the local person needs no session.
  const owner = await admit(
    { ...remote, ...navigation },
    "/fans",
    behindT3({ kind: "authenticated", role: "owner", sessionKind: "tailnet" }),
  );
  expect(owner).toMatchObject({ principal: { kind: "tailnet", login: "owner:tailnet" } });
  expect(owner).toHaveProperty("setCookie");
  expect(await admit(loopback, "/pe/features", behindT3({ kind: "absent" }))).toMatchObject({
    principal: { kind: "local" },
  });
});

test("one normalizer: a dot segment never reaches Pe as a Pe path", async () => {
  const options = behindT3({ kind: "absent" });
  for (const path of ["/pe/../api/auth/session", "/pe/%2e%2e/api/auth/session"])
    expect(await admit(loopback, path, options)).not.toHaveProperty(
      "refusal.code",
      "identity.path",
    );
  const { normalizePePath } = await import("../src/pe-path.ts");
  expect(normalizePePath("/pe/../api/auth/session")).toBe("/api/auth/session");
  expect(normalizePePath("/pe/%2e%2e/api/auth/session")).toBe("/api/auth/session");
  expect(normalizePePath("/pe\\..\\api")).toBe("/api");
  expect(normalizePePath("//pe/mcp")).toBe("/pe/mcp");
  expect(normalizePePath("http://evil/pe")).toBeNull();
  expect(normalizePePath("/a%ZZ")).toBeNull();
});

test("one normalizer: an encoded slash is refused, never split into segments the router keeps whole", async () => {
  const { normalizePePath } = await import("../src/pe-path.ts");
  for (const slash of ["%2F", "%2f", "%5C", "%5c"]) {
    expect(normalizePePath(`/pe/plugins/pod${slash}x`)).toBeNull();
    expect(normalizePePath(`/pe/feedback/a${slash}b/deliver?x=1`)).toBeNull();
    // Admission refuses before permission matching can judge a route other than the one served.
    const options = behindT3({ kind: "absent" });
    expect(await admit(loopback, `/pe/plugins/pod${slash}x`, options, "PUT")).toMatchObject({
      refusal: { code: "identity.path" },
    });
    expect(await admit(loopback, `/pe/feedback/a${slash}b/deliver`, options, "POST")).toMatchObject(
      { refusal: { code: "identity.path" } },
    );
  }
  // An encoded slash in the query is not part of the path.
  expect(normalizePePath("/pe/sign-in?next=%2Ffans")).toBe("/pe/sign-in");
  // Double-encoded stays one literal segment, as the router sees it.
  expect(normalizePePath("/pe/plugins/pod%252Fx")).toBe("/pe/plugins/pod%2Fx");
});

test("already-normalized percent literals keep declared route permissions without double-decoding", async () => {
  const pea = {
    kind: "pea" as const,
    context: "t3:T:R1",
    thread: "T",
    run: { thread: "T", turn: "R1" },
    root: { thread: "T", turn: "R1" },
  };
  const options = behindT3({ kind: "absent" }, { live: pea });
  const peaHeaders = {
    ...loopback,
    authorization: "Bearer live",
    [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
  };
  const mcpHeader = mintContext({ kind: "external-mcp", label: "agent" });
  const humanHeader = mintContext({ kind: "human", via: "cli" });
  try {
    const mcpHeaders = {
      ...loopback,
      [HOST_CONTEXT_HEADER]: mcpHeader,
      [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
    };
    const humanHeaders = {
      ...loopback,
      [HOST_CONTEXT_HEADER]: humanHeader,
      [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
    };
    // `%25zz` decodes once in `normalizePePath` to `%zz`; permission matching must still match
    // the declared route (`admin` / human-only) instead of throwing or falling open to `caller`.
    expect(await admit(peaHeaders, "/pe/plugins/pod%25zz", options, "PUT")).toMatchObject({
      refusal: { code: "human.only" },
    });
    expect(await admit(peaHeaders, "/pe/feedback/id%25zz/deliver", options, "POST")).toMatchObject({
      refusal: { code: "human.only" },
    });
    expect(await admit(mcpHeaders, "/pe/plugins/pod%25zz", options, "PUT")).toMatchObject({
      refusal: { code: "human.only" },
    });
    // A local human caller is admitted cleanly on the same path without URIError.
    expect(await admit(humanHeaders, "/pe/plugins/pod%25zz", options, "PUT")).toMatchObject({
      caller: { kind: "human" },
    });
    // Single-decode malformed percent-encoding is still refused as `identity.path`.
    expect(await admit(peaHeaders, "/pe/plugins/pod%zz", options, "PUT")).toMatchObject({
      refusal: { code: "identity.path" },
    });
  } finally {
    retireContextFromHeader(mcpHeader);
    retireContextFromHeader(humanHeader);
  }
});
