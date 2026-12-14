import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { expect, test } from "vite-plus/test";
import { checkoutIngress, checkoutServiceName } from "./dev-proxy.ts";
import { checkoutRoot } from "./checkout-paths.ts";

test("P-036 & P-044(c): dead POST /pe/reading is removed and borrowed-mode dev-proxy allows POST /pe/reads/value while refusing writes and readsOnly write-kinds", async () => {
  expect("reading.get" in httpRoutes).toBe(false);

  const upstreamHits: Array<{ method: string; url: string; body: string }> = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      upstreamHits.push({ method: req.method ?? "", url: req.url ?? "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proxied: true, url: req.url }));
    });
  });

  const middlewares: Array<
    (
      req: IncomingMessage,
      res: ServerResponse,
      next: (err?: unknown) => void,
    ) => void | Promise<void>
  > = [];
  const plugin = checkoutIngress();
  const configureServer = plugin.configureServer;
  if (typeof configureServer !== "function") throw new Error("Expected configureServer hook");
  Reflect.apply(configureServer, undefined, [
    {
      middlewares: {
        use: (fn: (typeof middlewares)[number]) => {
          middlewares.push(fn);
        },
      },
    },
  ]);

  const proxy = createServer((req, res) => {
    const run = middlewares[0];
    if (!run) {
      res.statusCode = 500;
      res.end("No middleware");
      return;
    }
    void Promise.resolve(
      run(req, res, () => {
        res.statusCode = 204;
        res.end();
      }),
    );
  });

  const prevCheckout = process.env.PE_WEB_READ_HOST_CHECKOUT;
  const prevBaseUrl = process.env.PE_TOOLS_HOST_BASE_URL;
  const prevService = process.env.PE_TOOLS_HOST_SERVICE_NAME;
  try {
    upstream.listen(0, "127.0.0.1");
    proxy.listen(0, "127.0.0.1");
    await Promise.all([once(upstream, "listening"), once(proxy, "listening")]);
    const upAddr = upstream.address();
    const proxyAddr = proxy.address();
    if (!upAddr || typeof upAddr === "string" || !proxyAddr || typeof proxyAddr === "string") {
      throw new Error("Expected TCP addresses");
    }

    process.env.PE_WEB_READ_HOST_CHECKOUT = checkoutRoot;
    process.env.PE_TOOLS_HOST_BASE_URL = `http://127.0.0.1:${upAddr.port}`;
    delete process.env.PE_TOOLS_HOST_SERVICE_NAME;
    const serviceName = checkoutServiceName();
    const proxyOrigin = `http://127.0.0.1:${proxyAddr.port}`;

    // 1. Safe POST /pe/reads/value (`host.resource` -> `shell`) is allowed and forwarded
    const shellRes = await fetch(`${proxyOrigin}/pe/reads/value`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({ read: "host.resource", args: { kind: "shell" } }),
    });
    expect(shellRes.status).toBe(200);
    expect(await shellRes.json()).toEqual({ proxied: true, url: "/pe/reads/value" });

    // 2. Non-host.resource read over POST /pe/reads/value is allowed and forwarded
    const settingsRes = await fetch(`${proxyOrigin}/pe/reads/value`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({ read: "settings.tiers", args: {} }),
    });
    expect(settingsRes.status).toBe(200);

    // 3. P-044(c): `readsOnly` blocks TransactRead `families-matrix` resource read AND raw `/call` with 403
    const matrixReadRes = await fetch(`${proxyOrigin}/pe/reads/value`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({
        read: "host.resource",
        args: { kind: "families-matrix", documentKey: "doc-1" },
      }),
    });
    expect(matrixReadRes.status).toBe(403);

    const matrixCallRes = await fetch(`${proxyOrigin}/call`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({ key: "revit.matrix.loaded-families", request: {} }),
    });
    expect(matrixCallRes.status).toBe(403);

    // 4. Invalid POST /pe/reads/value body is refused with 403
    const badReadRes = await fetch(`${proxyOrigin}/pe/reads/value`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({}),
    });
    expect(badReadRes.status).toBe(403);

    // 5. Retired POST /pe/reading is refused with 403
    const retiredRes = await fetch(`${proxyOrigin}/pe/reading`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({ kind: "shell" }),
    });
    expect(retiredRes.status).toBe(403);

    // 6. Write routes remain blocked with 403
    const writeWorkRes = await fetch(`${proxyOrigin}/pe/route-state/fans/apply`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({}),
    });
    expect(writeWorkRes.status).toBe(403);

    const writeActionRes = await fetch(`${proxyOrigin}/actions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({}),
    });
    expect(writeActionRes.status).toBe(403);

    expect(upstreamHits.map((h) => `${h.method} ${h.url}`)).toEqual([
      "POST /pe/reads/value",
      "POST /pe/reads/value",
    ]);
  } finally {
    if (prevCheckout === undefined) delete process.env.PE_WEB_READ_HOST_CHECKOUT;
    else process.env.PE_WEB_READ_HOST_CHECKOUT = prevCheckout;
    if (prevBaseUrl === undefined) delete process.env.PE_TOOLS_HOST_BASE_URL;
    else process.env.PE_TOOLS_HOST_BASE_URL = prevBaseUrl;
    if (prevService === undefined) delete process.env.PE_TOOLS_HOST_SERVICE_NAME;
    else process.env.PE_TOOLS_HOST_SERVICE_NAME = prevService;
    upstream.close();
    proxy.close();
  }
});
