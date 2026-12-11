import { hostProcessIdentity, sourceHostServiceName } from "@pe/host-contracts/service-identity";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { expect, test, vi } from "vite-plus/test";
import { hostOpSafety } from "@pe/host-contracts/generated";
import { checkoutRoot } from "../checkout-paths.ts";
import {
  checkoutIngress,
  checkoutServiceName,
  devHostProxy,
  isCheckoutRequest,
  readHostRequest,
  isAppNavigation,
} from "../dev-proxy.ts";

test("borrowed host mode changes only web identity and permits Ducts reads, never writes", () => {
  try {
    vi.stubEnv("PE_WEB_READ_HOST_CHECKOUT", checkoutRoot);
    vi.stubEnv("PE_TOOLS_HOST_BASE_URL", "http://127.0.0.1:12345");
    expect(checkoutServiceName()).toBe(sourceHostServiceName(checkoutRoot));
    expect(readHostRequest("POST", "/pe/reading", { kind: "inventory" })).toBe(true);
    expect(readHostRequest("GET", "/pe/resources?keys=[]")).toBe(false);
    expect(readHostRequest("POST", "/call", { key: "ducts.snapshot.roster", request: {} })).toBe(
      true,
    );
    expect(readHostRequest("POST", "/call", { key: "ducts.tables", request: {} })).toBe(true);
    for (const [method, path, body] of [
      ["POST", "/call", { key: "ducts.apply" }],
      ["POST", "/pe/route-state/duct-systems/apply", {}],
      ["POST", "/host/shutdown", {}],
    ] as const)
      expect(readHostRequest(method, path, body)).toBe(false);
    vi.stubEnv("PE_TOOLS_HOST_BASE_URL", "https://remote.example");
    expect(checkoutServiceName).toThrow("127.0.0.1");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("borrowed calls follow generated safety metadata, including rolled-back transaction refusals", () => {
  for (const [key, safety] of Object.entries(hostOpSafety))
    expect(readHostRequest("POST", "/call", { key }), key).toBe(safety.effect === "Read");
  for (const key of [
    "family.look",
    "family.loadTest",
    "family.plan",
    "families.plan",
    "op.cancel",
    "unknown",
    "toString",
  ])
    expect(readHostRequest("POST", "/call", { key }), key).toBe(false);
  for (const path of ["/captures", `/captures/${"a".repeat(64)}.png`, "/feed", "/feed?after=7"])
    expect(readHostRequest("GET", path)).toBe(true);
  expect(readHostRequest("POST", "/captures")).toBe(false);
  expect(readHostRequest("POST", "/feed")).toBe(false);
  expect(readHostRequest("POST", "/schedules/readings", { key: "schedule.grid.snapshot" })).toBe(
    true,
  );
  expect(readHostRequest("POST", "/schedules/readings", { key: "schedule.grid.push" })).toBe(false);
  expect(readHostRequest("POST", "/family/readings", { key: "parameter-links.read" })).toBe(true);
  expect(readHostRequest("POST", "/family/readings", { key: "family.apply" })).toBe(false);
  expect(
    readHostRequest("POST", "/family/readings", {
      key: "parameter-links.read",
      input: { evaluate: true },
    }),
  ).toBe(false);
  expect(
    readHostRequest("POST", "/pe/reading", {
      kind: "families-matrix",
      target: "C:/x.rvt",
      filter: {
        categoryNames: ["Mechanical Equipment"],
        familyNames: [],
        placementScope: "AllLoaded",
      },
    }),
  ).toBe(false);
  expect(readHostRequest("POST", "/pe/reading", { kind: "inventory" })).toBe(true);
  for (const body of [undefined, {}, { kind: "unknown" }])
    expect(readHostRequest("POST", "/pe/reading", body)).toBe(false);
  expect(readHostRequest("GET", "/pe/resources?connection=owned")).toBe(false);
  expect(readHostRequest("POST", "/pe/resource-subscriptions", { add: [], remove: [] })).toBe(
    false,
  );
});

test("document requests reach the app before API routing, without turning API doors into documents", () => {
  for (const url of ["/families", "/ops"])
    for (const headers of [{ accept: "text/html" }, { "sec-fetch-mode": "navigate" }])
      expect(isAppNavigation({ method: "GET", url, headers }), url).toBe(true);
  for (const url of [
    "/call",
    "/feed?after=7",
    "/host/shutdown",
    "/pages/probe/",
    "/captures",
    "/captures/" + "a".repeat(64) + ".png",
  ])
    expect(isAppNavigation({ method: "GET", url, headers: { accept: "text/html" } }), url).toBe(
      false,
    );
});

test("borrowed frontend forwards reads with host origin and refuses mutations before dispatch", async () => {
  const { createServer: createVite } = await import("vite-plus");
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "pe-borrowed-proxy-"));
  const forwarded: {
    url?: string;
    origin?: string;
    referer?: string;
    load?: string;
    body: string;
  }[] = [];
  const backend = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    forwarded.push({
      url: req.url,
      origin: req.headers.origin,
      referer: req.headers.referer,
      ...(req.headers["x-pe-page-load"] ? { load: String(req.headers["x-pe-page-load"]) } : {}),
      body,
    });
    res.end("read");
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const target = `http://127.0.0.1:${(backend.address() as { port: number }).port}`;
  vi.stubEnv("PE_WEB_READ_HOST_CHECKOUT", checkoutRoot);
  vi.stubEnv("PE_TOOLS_HOST_BASE_URL", target);
  const vite = await createVite({
    configFile: false,
    root,
    plugins: [checkoutIngress()],
    server: { host: "127.0.0.1", port: 0 },
    logLevel: "silent",
  });
  try {
    await vite.listen();
    const origin = `http://127.0.0.1:${(vite.httpServer!.address() as { port: number }).port}`;
    const headers = {
      origin,
      referer: `${origin}/ducts`,
      "content-type": "application/json",
      "x-pe-runtime-service": checkoutServiceName(),
    };
    const send = (key: string) =>
      fetch(`${origin}/call`, {
        method: "POST",
        headers,
        body: JSON.stringify({ key, request: {} }),
      });
    expect((await send("ducts.snapshot.roster")).status).toBe(200);
    expect(forwarded).toEqual([
      {
        url: "/call",
        origin: target,
        referer: `${target}/ducts`,
        body: JSON.stringify({ key: "ducts.snapshot.roster", request: {} }),
      },
    ]);
    for (const key of ["ducts.apply", "script.execute", "revit.context.show-elements"]) {
      const refused = await send(key);
      expect(refused.status).toBe(403);
      expect(refused.headers.get("content-type")).toBe("application/json");
      expect(await refused.json()).toEqual({
        error: {
          code: "read-only-frontend",
          message: "This frontend borrows host reads only. Writes and host lifecycle are disabled.",
        },
      });
    }
    for (const path of ["/admin/shutdown", "/pe/route-state/duct-systems/apply"])
      expect((await fetch(`${origin}${path}`, { method: "POST", headers })).status).toBe(403);
    expect(forwarded).toHaveLength(1);
    const body = JSON.stringify({ kind: "inventory" });
    expect(
      (
        await fetch(`${origin}/pe/reading`, {
          method: "POST",
          headers,
          body,
        })
      ).status,
    ).toBe(200);
    expect(forwarded.at(-1)).toMatchObject({
      url: "/pe/reading",
      body,
    });
    // A Page's read keeps its opaque origin: the host names a Page only by `Origin: null` and its
    // load, and the app's origin here would turn the Page into an anonymous browser request.
    // Mutant, run red once (2026-11-30): the borrowed branch forwarded the host's origin.
    const page = await fetch(`${origin}/pages/probe/state`, {
      headers: {
        origin: "null",
        "x-pe-page-load": "load-token",
        "x-pe-runtime-service": checkoutServiceName(),
      },
    });
    expect(page.status).toBe(200);
    expect(forwarded.at(-1)).toMatchObject({
      url: "/pages/probe/state",
      origin: "null",
      load: "load-token",
    });
    expect(forwarded.at(-1)!.referer).toBeUndefined();
  } finally {
    await vite.close();
    backend.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    vi.unstubAllEnvs();
  }
});

test("access-053/036: dev SPA navigation forwards the host's minted cookie; Page iframes never mint", async () => {
  const fetch = vi.fn(
    async () =>
      new Response(null, {
        status: 302,
        headers: { "set-cookie": "pe-browser-owner=host-minted; HttpOnly" },
      }),
  );
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv(hostProcessIdentity.hostBaseUrlVariable, "http://127.0.0.1:5180");
  const use = vi.fn();
  const plugin = checkoutIngress();
  if (typeof plugin.configureServer !== "function") throw Error("missing ingress");
  await plugin.configureServer.call({} as never, { middlewares: { use } } as never);
  const middleware = use.mock.calls[0]![0];
  const response = { setHeader: vi.fn(), end: vi.fn() };
  const next = vi.fn();
  const request = {
    method: "GET",
    url: "/pea",
    socket: { localPort: 8123 },
    headers: {
      host: "127.0.0.1:8123",
      accept: "text/html",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    },
  };
  try {
    await middleware(request, response, next);
    expect(response.setHeader).toHaveBeenCalledWith(
      "set-cookie",
      "pe-browser-owner=host-minted; HttpOnly",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
    fetch.mockClear();
    await middleware(
      {
        ...request,
        url: "/pages/probe/",
        headers: { ...request.headers, "sec-fetch-dest": "iframe" },
      },
      response,
      next,
    );
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("same-checkout no-Revit host is distinct; foreign configured owner refuses", () => {
  try {
    const base = sourceHostServiceName(checkoutRoot);
    vi.stubEnv(hostProcessIdentity.serviceNameVariable, `${base}-no-revit`);
    const proxy = new EventEmitter();
    Object.values(devHostProxy("http://127.0.0.1:5180"))[0]!.configure?.(
      proxy as never,
      {} as never,
    );
    const outgoing = { setHeader: vi.fn() };
    proxy.emit("proxyReq", outgoing, {}, new EventEmitter());
    expect(outgoing.setHeader).toHaveBeenCalledWith("x-pe-runtime-service", `${base}-no-revit`);
    vi.stubEnv(hostProcessIdentity.serviceNameVariable, "host-foreign");
    expect(() => devHostProxy("http://127.0.0.1:5180")).toThrow("checkout");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("every HTTP and websocket proxy request binds this checkout", () => {
  const proxy = new EventEmitter();
  const [pattern, config] = Object.entries(devHostProxy("http://127.0.0.1:5180"))[0]!;
  // The change stream is a host door, never a document Vite serves.
  for (const url of ["/feed", "/feed?after=7"])
    expect(new RegExp(pattern).test(url), url).toBe(true);
  expect(new RegExp(pattern).test("/feedback")).toBe(false);
  config.configure?.(proxy as never, {} as never);
  const outgoing = { setHeader: vi.fn(), destroy: vi.fn() };
  const request = {
    headers: { host: "127.0.0.1:8123" },
    socket: { localPort: 8123 },
  };
  proxy.emit("proxyReq", outgoing, request, new EventEmitter());
  proxy.emit("proxyReqWs", outgoing, request, { end: vi.fn() });
  expect(outgoing.setHeader.mock.calls).toEqual([
    ["x-pe-runtime-service", sourceHostServiceName(checkoutRoot)],
    ["x-pe-runtime-service", sourceHostServiceName(checkoutRoot)],
  ]);
  expect(outgoing.destroy).not.toHaveBeenCalled();
});

test("a stale browser page cannot follow a port into another checkout", () => {
  const request = {
    headers: { host: "127.0.0.1:8123", "x-pe-runtime-service": "host-foreign" },
    socket: { localPort: 8123 },
    url: "/call",
  };
  expect(isCheckoutRequest(request)).toBe(false);
  expect(
    isCheckoutRequest({
      ...request,
      headers: { host: "127.0.0.1:8123" },
      url: "/pe/readings?peRuntimeService=host-foreign",
    }),
  ).toBe(false);
});

test("unbound browser API requests refuse before the proxy supplies its owner", async () => {
  const config = Object.values(devHostProxy("http://127.0.0.1:5180"))[0]!;
  const response = { statusCode: 200, end: vi.fn() };
  const req = {
    method: "POST",
    url: "/call",
    headers: { "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" },
  };
  expect(await config.bypass?.(req as never, response as never, config)).toBe(false);
  expect(response.statusCode).toBe(403);
  expect(response.end).toHaveBeenCalled();
});

test("a Page's preflight reaches the host; its unmarked request does not", async () => {
  const config = Object.values(devHostProxy("http://127.0.0.1:5180"))[0]!;
  const preflight = {
    method: "OPTIONS",
    url: "/pages/report/state",
    headers: {
      origin: "null",
      "sec-fetch-site": "cross-site",
      "access-control-request-method": "GET",
    },
  };
  const passed = { statusCode: 200, end: vi.fn() };
  expect(await config.bypass?.(preflight as never, passed as never, config)).toBeUndefined();
  expect(passed.statusCode).toBe(200);
  const refused = { statusCode: 200, end: vi.fn() };
  const unmarked = { ...preflight, method: "GET", headers: { origin: "null" } };
  expect(await config.bypass?.(unmarked as never, refused as never, config)).toBe(false);
  expect(refused.statusCode).toBe(403);
});

test("checkout ingress accepts only its bound authority and exact optional Origin", () => {
  const request = (headers: IncomingMessage["headers"]) =>
    ({ headers, socket: { localPort: 8123 } }) as IncomingMessage;
  // A Page's opaque origin passes to the host, which admits it only with a live load (ADR 0062).
  for (const origin of [undefined, "null", "http://127.0.0.1:8123"])
    expect(isCheckoutRequest(request({ host: "127.0.0.1:8123", origin }))).toBe(true);
  for (const headers of [
    { host: "localhost:8123" },
    { host: "box.tailabc.ts.net" },
    { host: "localhost:8123", origin: "null" },
    { host: "127.0.0.1:8123", origin: "http://127.0.0.1:8124" },
    { host: "evil.example", "x-forwarded-host": "127.0.0.1:8123" },
  ])
    expect(isCheckoutRequest(request(headers))).toBe(false);
});

test("localhost top-level app navigations 307 to 127.0.0.1 before mint/proxy; all other localhost or foreign requests 403", async () => {
  const fetch = vi.fn(
    async () =>
      new Response(null, {
        status: 302,
        headers: { "set-cookie": "pe-browser-owner=host-minted; HttpOnly" },
      }),
  );
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv(hostProcessIdentity.hostBaseUrlVariable, "http://127.0.0.1:5180");
  const use = vi.fn();
  const plugin = checkoutIngress();
  if (typeof plugin.configureServer !== "function") throw Error("missing ingress");
  await plugin.configureServer.call({} as never, { middlewares: { use } } as never);
  const middleware = use.mock.calls[0]![0];
  const serviceName = checkoutServiceName();

  const run = async (req: { method: string; url: string; headers: IncomingMessage["headers"] }) => {
    const headers = new Map<string, string>();
    const response = {
      statusCode: 200,
      setHeader: vi.fn((k: string, v: string) => headers.set(k.toLowerCase(), v)),
      end: vi.fn(),
    };
    const next = vi.fn();
    await middleware({ ...req, socket: { localPort: 8123 } }, response, next);
    return { statusCode: response.statusCode, headers, next };
  };

  try {
    // 307 Temporary Redirect: absent Origin, exact localhost Origin, query preservation, valid optional marker
    for (const [label, req, expectedLocation] of [
      [
        "absent origin with query",
        {
          method: "GET",
          url: "/pea?tab=ducts&view=1",
          headers: {
            host: "localhost:8123",
            accept: "text/html",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        },
        "http://127.0.0.1:8123/pea?tab=ducts&view=1",
      ],
      [
        "exact localhost origin",
        {
          method: "GET",
          url: "/ops?filter=read",
          headers: {
            host: "localhost:8123",
            origin: "http://localhost:8123",
            accept: "text/html",
          },
        },
        "http://127.0.0.1:8123/ops?filter=read",
      ],
      [
        "valid optional runtime marker",
        {
          method: "GET",
          url: `/families?peRuntimeService=${encodeURIComponent(serviceName)}`,
          headers: {
            host: "localhost:8123",
            accept: "text/html",
            "x-pe-runtime-service": serviceName,
          },
        },
        `http://127.0.0.1:8123/families?peRuntimeService=${encodeURIComponent(serviceName)}`,
      ],
    ] as const) {
      const res = await run(req);
      expect(res.statusCode, label).toBe(307);
      expect(res.headers.get("location"), label).toBe(expectedLocation);
      expect(res.headers.get("set-cookie"), label).toBeUndefined();
      expect(res.next, label).not.toHaveBeenCalled();
    }
    expect(fetch).not.toHaveBeenCalled();

    // Refusals (403): API, Page docs/assets, iframe, CORS preflight, WS upgrade, API-only paths, foreign host/origin/marker
    const navHeaders = {
      host: "localhost:8123",
      accept: "text/html",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    };
    for (const [label, req] of [
      ["API POST /call", { method: "POST", url: "/call", headers: { host: "localhost:8123" } }],
      ["API GET /call", { method: "GET", url: "/call", headers: navHeaders }],
      ["API GET /feed", { method: "GET", url: "/feed?after=7", headers: navHeaders }],
      ["Page document", { method: "GET", url: "/pages/probe/", headers: navHeaders }],
      [
        "Page asset",
        {
          method: "GET",
          url: "/pages/pe.js",
          headers: { host: "localhost:8123", "sec-fetch-dest": "script" },
        },
      ],
      [
        "non-top-level iframe",
        {
          method: "GET",
          url: "/pea",
          headers: { ...navHeaders, "sec-fetch-dest": "iframe" },
        },
      ],
      [
        "CORS preflight",
        {
          method: "OPTIONS",
          url: "/pea",
          headers: {
            host: "localhost:8123",
            origin: "http://localhost:8123",
            "access-control-request-method": "GET",
          },
        },
      ],
      [
        "WebSocket upgrade",
        {
          method: "GET",
          url: "/pea",
          headers: { ...navHeaders, upgrade: "websocket", connection: "Upgrade" },
        },
      ],
      [
        "API-only /family/readings",
        { method: "GET", url: "/family/readings", headers: navHeaders },
      ],
      [
        "API-only /family/readings with query",
        { method: "GET", url: "/family/readings?a=1", headers: navHeaders },
      ],
      [
        "API-only /families/readings",
        { method: "GET", url: "/families/readings", headers: navHeaders },
      ],
      [
        "API-only /schedules/readings",
        { method: "GET", url: "/schedules/readings", headers: navHeaders },
      ],
      [
        "foreign host",
        { method: "GET", url: "/pea", headers: { ...navHeaders, host: "evil.example" } },
      ],
      [
        "wrong localhost port",
        { method: "GET", url: "/pea", headers: { ...navHeaders, host: "localhost:9999" } },
      ],
      [
        "foreign origin",
        {
          method: "GET",
          url: "/pea",
          headers: { ...navHeaders, origin: "http://evil.example" },
        },
      ],
      [
        "opaque null origin on localhost",
        { method: "GET", url: "/pea", headers: { ...navHeaders, origin: "null" } },
      ],
      [
        "mismatched header runtime marker",
        {
          method: "GET",
          url: "/pea",
          headers: { ...navHeaders, "x-pe-runtime-service": "host-foreign" },
        },
      ],
      [
        "mismatched query runtime marker",
        {
          method: "GET",
          url: "/pea?peRuntimeService=host-foreign",
          headers: navHeaders,
        },
      ],
    ] as const) {
      const res = await run(req);
      expect(res.statusCode, label).toBe(403);
      expect(res.headers.get("location"), label).toBeUndefined();
      expect(res.next, label).not.toHaveBeenCalled();
    }
    expect(fetch).not.toHaveBeenCalled();

    // WebSocket proxy upgrade on localhost refuses with 403
    const proxy = new EventEmitter();
    Object.values(devHostProxy("http://127.0.0.1:5180"))[0]!.configure?.(
      proxy as never,
      {} as never,
    );
    const outgoing = { setHeader: vi.fn(), destroy: vi.fn() };
    const socket = { end: vi.fn() };
    proxy.emit(
      "proxyReqWs",
      outgoing,
      { headers: { host: "localhost:8123" }, socket: { localPort: 8123 }, url: "/events" },
      socket,
    );
    expect(outgoing.destroy).toHaveBeenCalledTimes(1);
    expect(socket.end).toHaveBeenCalledWith(expect.stringContaining("403 Forbidden"));
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

/**
 * F2 (acceptance 2026-10-13): through the checkout frontend a Page navigation and its `<script>`
 * and `<link>` loads carry no runtime marker (a browser cannot add a header to them), so the guard
 * refused them. The host writes its own marker into the pe.js it serves and every request pe.js
 * makes carries it, so Page documents and static assets pass; every API door keeps the guard.
 */
test("the real proxy forwards Page documents and assets and still refuses unmarked API requests", async () => {
  const { createServer: createVite } = await import("vite-plus");
  const { createServer, request } = await import("node:http");
  const { once } = await import("node:events");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const forwarded: string[] = [];
  const backend = createServer((req, res) => {
    forwarded.push(`${req.method} ${req.url}`);
    res.end("host");
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const backendPort = (backend.address() as { port: number }).port;
  const root = mkdtempSync(join(tmpdir(), "pe-dev-proxy-"));
  const vite = await createVite({
    configFile: false,
    root,
    logLevel: "silent",
    server: {
      host: "127.0.0.1",
      port: 0,
      proxy: devHostProxy(`http://127.0.0.1:${backendPort}`),
    },
  });
  try {
    await vite.listen();
    const port = (vite.httpServer!.address() as { port: number }).port;
    const send = (method: string, path: string, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            method,
            path,
            headers: { "sec-fetch-site": "same-origin", ...headers },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
    const navigate = {
      accept: "text/html",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    };
    expect(await send("GET", "/pages/probe/", navigate)).toBe(200);
    expect(await send("GET", "/pages", navigate)).toBe(200);
    expect(
      await send("GET", "/pages/pe.js", {
        "sec-fetch-mode": "no-cors",
        "sec-fetch-dest": "script",
      }),
    ).toBe(200);
    expect(
      await send("GET", "/pages/pe.css", {
        "sec-fetch-mode": "no-cors",
        "sec-fetch-dest": "style",
      }),
    ).toBe(200);
    expect(
      await send("GET", "/pages/probe/chart.png", {
        "sec-fetch-mode": "no-cors",
        "sec-fetch-dest": "image",
      }),
    ).toBe(200);
    // API doors, including the Page's own, keep the guard when unmarked.
    const api = { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
    expect(await send("POST", "/pages/probe/act", api)).toBe(403);
    expect(await send("GET", "/pages/probe/state", api)).toBe(403);
    expect(await send("POST", "/actions", api)).toBe(403);
    expect(await send("GET", "/call", navigate)).toBe(403);
    expect(forwarded).toEqual([
      "GET /pages/probe/",
      "GET /pages",
      "GET /pages/pe.js",
      "GET /pages/pe.css",
      "GET /pages/probe/chart.png",
    ]);
  } finally {
    await vite.close();
    backend.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test.each([false, true])(
  "the dev proxy (borrowed=%s) delivers a 351-second read and forwards leaving to the host",
  async (borrowed) => {
    const { createServer: createVite } = await import("vite-plus");
    const { createServer, request } = await import("node:http");
    const { once } = await import("node:events");
    let accepted!: () => void;
    let entered = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    let left!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      left = resolve;
    });
    const backend = createServer(async (req, res) => {
      for await (const _ of req) {
        /* consume the complete POST before waiting */
      }
      if (req.headers["x-leave"]) {
        res.once("close", left);
        accepted();
      } else {
        setTimeout(() => res.end("scene artifact"), 351_000);
        accepted();
      }
    });
    backend.setTimeout(0);
    backend.listen(0, "127.0.0.1");
    await once(backend, "listening");
    const target = `http://127.0.0.1:${(backend.address() as { port: number }).port}`;
    vi.stubEnv("PE_TOOLS_HOST_BASE_URL", target);
    if (borrowed) vi.stubEnv("PE_WEB_READ_HOST_CHECKOUT", checkoutRoot);
    const proxy = devHostProxy(target);
    expect(Object.values(proxy)[0]).toMatchObject({ timeout: 0, proxyTimeout: 0 });
    const vite = await createVite({
      configFile: false,
      plugins: [checkoutIngress()],
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0, proxy },
    });
    try {
      await vite.listen();
      const origin = `http://127.0.0.1:${(vite.httpServer!.address() as { port: number }).port}`;
      const send = (leave = false) => {
        const client = request(`${origin}/call`, {
          method: "POST",
          headers: {
            "x-pe-runtime-service": checkoutServiceName(),
            ...(leave ? { "x-leave": "yes" } : {}),
          },
        });
        const result = new Promise<string>((resolve, reject) => {
          client.on("error", reject);
          client.on("response", (res) => {
            let body = "";
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("end", () => resolve(body));
          });
        });
        client.end(
          JSON.stringify({ key: "revit.detail.space-scene", request: { elementIds: [101] } }),
        );
        return { client, result };
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const slow = send();
      await entered;
      await vi.advanceTimersByTimeAsync(351_000);
      expect(await slow.result).toBe("scene artifact");
      vi.useRealTimers();
      entered = new Promise<void>((resolve) => {
        accepted = resolve;
      });
      const leaving = send(true);
      const rejected = expect(leaving.result).rejects.toThrow("left");
      await entered;
      leaving.client.destroy(new Error("left"));
      await rejected;
      await disconnected;
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await vite.close();
      backend.closeAllConnections();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
    }
  },
);

test("single-owner door boundaries pin isAppNavigation, localhost redirect/refusal, and devHostProxy key matching", async () => {
  const navHeaders = {
    host: "localhost:8123",
    accept: "text/html",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  };

  for (const url of [
    "/ops",
    "/ops?filter=read",
    "/family",
    "/family/123",
    "/families",
    "/schedules",
    "/schedules/123",
  ])
    expect(isAppNavigation({ method: "GET", url, headers: navHeaders }), url).toBe(true);

  for (const url of [
    "/api",
    "/api/health",
    "/admin",
    "/admin/shutdown",
    "/actions",
    "/actions/recover",
    "/actions/foo",
    "/family/readings",
    "/family/readings?a=1",
    "/families/readings",
    "/families/readings?a=1",
    "/schedules/readings",
    "/schedules/readings?a=1",
  ])
    expect(isAppNavigation({ method: "GET", url, headers: navHeaders }), url).toBe(false);

  const [pattern] = Object.keys(devHostProxy("http://127.0.0.1:5180"));
  const proxyRe = new RegExp(pattern!);

  for (const url of [
    "/actions",
    "/actions?x=1",
    "/actions/recover",
    "/actions/resume",
    "/actions/cancel",
    "/actions/recover?x=1",
    "/ops",
    "/ops?filter=read",
    "/ops/123",
    "/family/readings",
    "/family/readings?a=1",
    "/families/readings",
    "/families/readings?a=1",
    "/schedules/readings",
    "/schedules/readings?a=1",
  ])
    expect(proxyRe.test(url), `proxy should match ${url}`).toBe(true);

  for (const url of [
    "/api",
    "/api/health",
    "/admin",
    "/admin/shutdown",
    "/actions/foo",
    "/actions/recover/extra",
    "/family",
    "/family/123",
    "/families",
    "/families/123",
    "/schedules",
    "/schedules/123",
    "/family/readings/extra",
    "/families/readings/extra",
    "/schedules/readings/extra",
  ])
    expect(proxyRe.test(url), `proxy must not match ${url}`).toBe(false);

  const use = vi.fn();
  const plugin = checkoutIngress();
  if (typeof plugin.configureServer !== "function") throw Error("missing ingress");
  await plugin.configureServer.call({} as never, { middlewares: { use } } as never);
  const middleware = use.mock.calls[0]![0];

  const run = async (url: string) => {
    const headers = new Map<string, string>();
    const response = {
      statusCode: 200,
      setHeader: vi.fn((k: string, v: string) => headers.set(k.toLowerCase(), v)),
      end: vi.fn(),
    };
    const next = vi.fn();
    await middleware(
      { method: "GET", url, headers: navHeaders, socket: { localPort: 8123 } },
      response,
      next,
    );
    return { statusCode: response.statusCode, location: headers.get("location"), next };
  };

  for (const url of ["/ops", "/family", "/families", "/schedules"]) {
    const res = await run(url);
    expect(res.statusCode, `localhost 307 for ${url}`).toBe(307);
    expect(res.location, `localhost location for ${url}`).toBe(`http://127.0.0.1:8123${url}`);
    expect(res.next, `next not called for ${url}`).not.toHaveBeenCalled();
  }

  for (const url of [
    "/api",
    "/admin",
    "/actions/foo",
    "/family/readings",
    "/families/readings",
    "/schedules/readings",
  ]) {
    const res = await run(url);
    expect(res.statusCode, `localhost 403 for ${url}`).toBe(403);
    expect(res.location, `no redirect location for ${url}`).toBeUndefined();
    expect(res.next, `next not called for ${url}`).not.toHaveBeenCalled();
  }
});
