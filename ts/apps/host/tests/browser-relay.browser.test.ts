import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import { connect, createServer as createTcpServer } from "node:net";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverService } from "@positive-energy/revit-client/pe-service";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import WebSocket, { WebSocketServer } from "ws";
import {
  attachBrowser,
  gestures,
  listBrowsers,
  openBrowser,
  type BrowserSession,
} from "@pe/browser";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import registerPePlugin from "../src/plugin.ts";
import { createMockPluginServer } from "./plugin-harness.ts";

const harness = createMockPluginServer(() => ({ kind: "absent" }));
let port: number;
let token: string;
const ownedToClose: BrowserSession[] = [];
const tempDirs: string[] = [];

beforeAll(async () => {
  await registerPePlugin(harness.host);
  ({ port } = await harness.listen());
  harness.fireListening(port);
  token = await waitForRelayReady(port);
}, 60_000);

afterEach(async () => {
  for (const s of ownedToClose.splice(0)) await s.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

afterAll(async () => {
  await harness.closeAll();
});

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

const call = (
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
  finish = true,
  on = port,
) =>
  new Promise<Reply>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: on, method, path, headers }, async (res) => {
      let text = "";
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode!, headers: res.headers, body: text });
      req.destroy();
    });
    req.once("error", reject);
    if (body) req.write(JSON.stringify(body));
    if (finish) req.end();
    else req.flushHeaders();
  });

const waitForRelayReady = (targetPort: number) => {
  const { rootPath, serviceName } = resolveDesktopHostConfig();
  return vi.waitFor(async () => {
    const receipt = await discoverService(rootPath, serviceName);
    if (receipt?.port !== targetPort) throw Error("The Host has not published its receipt");
    const serviceToken = receipt.token();
    const { status } = await call(
      "GET",
      "/pe/browser/sessions",
      { "x-pe-service-token": serviceToken },
      undefined,
      true,
      targetPort,
    );
    if (status !== 200) throw Error(`Browser relay not ready yet (HTTP ${status})`);
    return serviceToken;
  }, 10_000);
};

const upgradeStatus = (path: string, headers: Record<string, string>) =>
  new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    ws.once("open", () => {
      resolve(101);
      ws.close();
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode!);
      res.resume();
    });
    ws.once("error", reject);
  });

test.skipIf(process.platform === "win32")(
  "the relay refuses every route before acting unless a local caller holds the Host's service token",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "pe-relay-auth-"));
    tempDirs.push(dir);
    const marker = join(dir, "ran");
    const executablePath = join(dir, "marker.sh");
    await writeFile(executablePath, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    let upstreamHits = 0;
    const upstream = createServer((_req, res) => {
      upstreamHits++;
      res.writeHead(500).end();
    });
    upstream.on("connection", () => upstreamHits++);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const endpoint = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const session = await openBrowser({ id: "guarded", mode: "headless", lifetime: "session" });
    ownedToClose.push(session);
    expect(session.info.viaRelay).toBe(true);
    const good = { "x-pe-service-token": token };
    const refusedCallers = {
      "no token": {},
      "wrong token": { "x-pe-service-token": "00000000-0000-4000-8000-000000000000" },
      "foreign origin": { ...good, origin: "https://evil.example" },
      "foreign host name": { ...good, host: `evil.example:${port}` },
      "token in another header": { authorization: `Bearer ${token}` },
    };
    try {
      for (const [caller, headers] of Object.entries(refusedCallers)) {
        const replies = [
          await call("POST", "/pe/browser/launch", headers, { executablePath }),
          await call("POST", "/pe/browser/attach", headers, { endpoint }),
          await call("GET", "/pe/browser/sessions", headers),
          await call("DELETE", "/pe/browser/sessions/guarded", headers),
          await call("GET", "/pe/browser", headers),
          await call("POST", "/pe/browser/launch", headers, undefined, false),
        ];
        for (const reply of replies) {
          expect.soft(reply.status, caller).toBe(403);
          expect.soft(JSON.parse(reply.body).code, caller).toBe("Forbidden");
          expect.soft(reply.body + JSON.stringify(reply.headers), caller).not.toContain(token);
          expect.soft(reply.body, caller).not.toContain("guarded");
        }
        for (const id of ["guarded", "missing"])
          expect
            .soft(await upgradeStatus(`/pe/browser/ws/${id}`, headers), `${caller} ${id}`)
            .toBe(403);
      }
      expect(
        (await call("GET", `/pe/browser/sessions?x-pe-service-token=${token}&token=${token}`, {}))
          .status,
      ).toBe(403);
      expect(existsSync(marker)).toBe(false);
      expect(upstreamHits).toBe(0);

      const listed = await call("GET", "/pe/browser/sessions", good);
      expect(listed.status).toBe(200);
      expect(listed.body).toContain('"guarded"');
      expect(listed.body + JSON.stringify(session.info)).not.toContain(token);
      expect(await upgradeStatus("/pe/browser/ws/guarded", good)).toBe(101);
      const launched = await call("POST", "/pe/browser/launch", good, { executablePath });
      expect(launched.status).toBe(502);
      expect(JSON.parse(launched.body)).toMatchObject({
        code: "LaunchFailed",
        message: expect.stringContaining("already be open"),
      });
      expect(launched.body).not.toContain(token);
      expect(existsSync(marker)).toBe(true);
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
    }
  },
  60_000,
);

test("two chats share one connection to the browser, and one's stop leaves the other's tab and events alone", async () => {
  const upstreamHome = await mkdtemp(join(tmpdir(), "pe-relay-upstream-"));
  tempDirs.push(upstreamHome);
  const upstream = await openBrowser({ mode: "headless", home: upstreamHome, direct: true });
  ownedToClose.push(upstream);
  let connections = 0;
  const doorway = createTcpServer((client) => {
    connections++;
    const browser = connect(upstream.info.port!, "127.0.0.1");
    client.on("error", () => browser.destroy()).pipe(browser);
    browser.on("error", () => client.destroy()).pipe(client);
  });
  doorway.listen(0, "127.0.0.1");
  await once(doorway, "listening");
  const endpoint = new URL(upstream.info.endpoint);
  endpoint.port = String((doorway.address() as { port: number }).port);
  const attach = () => attachBrowser({ endpoint: endpoint.href });
  try {
    const [first, second] = await Promise.all([attach(), attach()]);
    expect(first.info).toMatchObject({ viaRelay: true, custody: "attached" });
    expect(first.info.id).not.toBe(second.info.id);
    const [p1, p2] = await Promise.all([
      first.page({ url: "data:text/html,<input aria-label=One>" }),
      second.page({ url: "data:text/html,<input aria-label=Two>" }),
    ]);
    expect(await gestures(p2).type("input", "half written")).toMatchObject({ outcome: "done" });

    await first.close();
    await vi.waitFor(async () => {
      const open = (await second.targets()).map(({ id }) => id);
      expect(open).not.toContain(p1.targetId);
      expect(open).toContain(p2.targetId);
    }, 5_000);
    expect(second.disconnected.aborted).toBe(false);
    expect(await p2.evaluate(() => document.querySelector("input")!.value)).toBe("half written");

    await second.close();
    const third = await attach();
    await vi.waitFor(async () =>
      expect((await third.targets()).map(({ id }) => id)).not.toContain(p2.targetId),
    );
    expect(connections).toBe(1);
    await upstream.close();
    await vi.waitFor(async () => {
      expect((await listBrowsers()).map(({ id }) => id)).not.toContain(third.info.id);
    }, 5_000);
  } finally {
    doorway.close();
  }
}, 60_000);

test("the Host deletes a temporary browser's profile when its window is closed", async () => {
  const session = await openBrowser({ id: "portal", mode: "headless", lifetime: "session" });
  expect(session.info.viaRelay).toBe(true);
  expect(existsSync(session.info.profile!)).toBe(true);
  await session.send("Browser.close").catch(() => undefined);
  await vi.waitFor(() => expect(existsSync(session.info.profile!)).toBe(false), 10_000);
});

test("relay isolates attached custody from owned browsers and preserves persistent profiles", async () => {
  const dlDir = await mkdtemp(join(tmpdir(), "pe-relay-dl-"));
  const persistentDir = await mkdtemp(join(tmpdir(), "pe-relay-profile-"));
  tempDirs.push(dlDir, persistentDir);
  const dlServer = createServer((_req, res) => {
    res.writeHead(200, {
      "content-type": "text/plain",
      "content-disposition": 'attachment; filename="submittal.txt"',
    });
    res.end("Greenheck EF-3\n");
  });
  dlServer.listen(0, "127.0.0.1");
  await once(dlServer, "listening");
  const dlPort = (dlServer.address() as { port: number }).port;

  try {
    const session = await openBrowser({
      id: "relay-owned",
      mode: "headless",
      persistent: true,
      profile: persistentDir,
      lifetime: "session",
    });
    expect(session.info.viaRelay).toBe(true);
    expect(session.info.custody).toBe("owned");
    expect(session.info.persistent).toBe(true);

    try {
      const attachedView = await attachBrowser({
        endpoint: session.info.upstreamEndpoint!,
        id: "attached-view",
      });
      expect(attachedView.info.custody).toBe("attached");
      expect(attachedView.info.id).toBe("attached-view");
      await attachedView.close();

      const page = await session.page({ url: "about:blank" });
      const dl = await page.download(
        async () => {
          await page.send("Page.navigate", { url: `http://127.0.0.1:${dlPort}/submittal.txt` });
        },
        { downloadDir: dlDir, timeoutMs: 15_000 },
      );
      expect(dl.filename).toBe("submittal.txt");
      expect(await readFile(dl.path, "utf8")).toBe("Greenheck EF-3\n");
    } finally {
      await session.close();
    }
    expect((await listBrowsers()).map((s) => s.id)).not.toContain("relay-owned");
    expect(await readFile(join(persistentDir, "Local State"), "utf8")).toContain("{");
  } finally {
    dlServer.closeAllConnections();
    await new Promise<void>((r) => dlServer.close(() => r()));
  }
});

test("two chats on the saved profile share its browser, and the launcher's stop leaves the other's tab open", async () => {
  const launch = () => openBrowser({ mode: "headless", persistent: true, lifetime: "session" });
  const first = await launch();
  ownedToClose.push(first);
  const second = await launch();
  ownedToClose.push(second);
  expect(first.info).toMatchObject({ viaRelay: true, custody: "owned" });
  expect(second.info).toMatchObject({
    viaRelay: true,
    custody: "attached",
    upstreamEndpoint: first.info.upstreamEndpoint,
  });
  const one = await first.page({ url: "data:text/html,<title>One" });
  const two = await second.page({ url: "data:text/html,<title>Two" });
  await first.close();
  await vi.waitFor(async () =>
    expect((await second.targets()).map(({ id }) => id)).not.toContain(one.targetId),
  );
  expect(await two.evaluate(() => document.title)).toBe("Two");

  const third = await launch();
  ownedToClose.push(third);
  expect(third.info.custody).toBe("owned");
  await second.close();
  await third.close();
  expect(await listBrowsers()).toEqual([]);
}, 60_000);

test("a browser that has not answered keeps one pending connection across attach calls", async () => {
  const sockets = new WebSocketServer({ noServer: true });
  sockets.on("connection", (socket) =>
    socket.on("message", (data) => {
      const { id } = JSON.parse(String(data));
      socket.send(JSON.stringify({ id, result: { product: "Held/1", userAgent: "held" } }));
    }),
  );
  let upgrades = 0;
  let allow = () => {};
  const browser = createServer();
  browser.on("upgrade", (req, socket, head) => {
    upgrades++;
    allow = () => sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit("connection", ws));
  });
  browser.listen(0, "127.0.0.1");
  await once(browser, "listening");
  const endpoint = `ws://127.0.0.1:${(browser.address() as { port: number }).port}/devtools/browser/held`;
  const good = { "x-pe-service-token": token };
  try {
    for (const id of ["waiting-1", "waiting-2"]) {
      const waiting = await call("POST", "/pe/browser/attach", good, {
        endpoint,
        id,
        timeoutMs: 300,
      });
      expect(waiting.status, waiting.body).not.toBe(200);
      expect(JSON.parse(waiting.body)).toMatchObject({
        code: "Timeout",
        message: expect.stringContaining("click Allow and attach again"),
      });
    }
    expect(upgrades).toBe(1);
    allow();
    const attached = await call("POST", "/pe/browser/attach", good, { endpoint, id: "held" });
    expect(attached.status, attached.body).toBe(200);
    expect(JSON.parse(attached.body)).toMatchObject({ id: "held", browser: "Held/1" });
    expect(upgrades).toBe(1);
  } finally {
    for (const socket of sockets.clients) socket.terminate();
    browser.closeAllConnections();
    await new Promise<void>((done) => browser.close(() => done()));
  }
});

test("a client keeps the token from whatever takes the port after its Host stops", async () => {
  const session = await openBrowser({ mode: "headless", lifetime: "session" });
  expect(session.info.viaRelay).toBe(true);
  await harness.closeAll();
  const seen: string[] = [];
  const squatter = createServer((req, res) => {
    seen.push(req.url ?? "");
    res.writeHead(200).end("{}");
  });
  squatter.listen(port, "127.0.0.1");
  await once(squatter, "listening");
  process.env.PE_BROWSER_RELAY_URL = `http://127.0.0.1:${port}`;
  try {
    await expect(session.close()).rejects.toMatchObject({ code: "HostUnavailable" });
    expect(await listBrowsers()).toEqual([]);
    expect(seen).toEqual([]);
  } finally {
    delete process.env.PE_BROWSER_RELAY_URL;
    squatter.closeAllConnections();
    await new Promise<void>((done) => squatter.close(() => done()));
  }
});

test("Pe.Host persists and replays Chrome 144+ X-DevTools-Auth-Token across host restarts", async () => {
  const seenAuthHeaders: Array<string | undefined> = [];
  const issuedToken = "chrome-approval-token-30m";
  const wss = new WebSocketServer({ noServer: true });
  wss.on("headers", (headers, req) => {
    if (!req.headers["x-devtools-auth-token"]) {
      headers.push(`X-DevTools-Auth-Token: ${issuedToken}`);
    }
  });
  const fakeChrome = createServer();
  fakeChrome.on("upgrade", (req, socket, head) => {
    const incoming = req.headers["x-devtools-auth-token"];
    seenAuthHeaders.push(Array.isArray(incoming) ? incoming[0] : incoming);
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data) => {
        const msg = JSON.parse(String(data)) as { id?: number; method?: string };
        if (msg.id && msg.method === "Browser.getVersion") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: { product: "Chrome/150.0.0.0", userAgent: "Chrome/150" },
            }),
          );
        } else if (msg.id) {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });
  });
  fakeChrome.listen(0, "127.0.0.1");
  await once(fakeChrome, "listening");
  const chromePort = (fakeChrome.address() as { port: number }).port;
  const endpoint = `ws://127.0.0.1:${chromePort}/devtools/browser/auth-token-test`;

  const startFreshHost = async () => {
    const nextHarness = createMockPluginServer(() => ({ kind: "absent" }));
    await registerPePlugin(nextHarness.host);
    const { port: nextPort } = await nextHarness.listen();
    nextHarness.fireListening(nextPort);
    await waitForRelayReady(nextPort);
    return nextHarness;
  };

  try {
    const host1 = await startFreshHost();
    try {
      const s1 = await attachBrowser({ endpoint });
      await s1.close();
    } finally {
      await host1.closeAll();
    }

    const host2 = await startFreshHost();
    try {
      const s2 = await attachBrowser({ endpoint });
      await s2.close();
    } finally {
      await host2.closeAll();
    }
  } finally {
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    fakeChrome.closeAllConnections();
    await new Promise<void>((r) => fakeChrome.close(() => r()));
  }

  expect(seenAuthHeaders).toEqual([undefined, issuedToken]);
}, 30_000);
