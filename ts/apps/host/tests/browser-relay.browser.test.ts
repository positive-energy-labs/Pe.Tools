import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reveal } from "@pe/host-contracts/credential-read";
import { serviceCredentials } from "@pe/host-contracts/node/service-credentials";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import WebSocket from "ws";
import {
  attachBrowser,
  connectBrowser,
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
  const { rootPath, serviceName } = resolveDesktopHostConfig();
  token = await vi.waitFor(async () => {
    const receipt = await serviceCredentials.discoverService(rootPath, serviceName);
    if (receipt?.port !== port) throw Error("The Host has not published its receipt");
    return reveal(receipt.token);
  }, 10_000);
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
) =>
  new Promise<Reply>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, async (res) => {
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

test("relay holds ONE upstream WebSocket, deduplicates attaches, multiplexes two clients, and evicts on browser exit", async () => {
  const upstreamHome = await mkdtemp(join(tmpdir(), "pe-relay-upstream-"));
  tempDirs.push(upstreamHome);
  const upstream = await openBrowser({ mode: "headless", home: upstreamHome, direct: true });
  ownedToClose.push(upstream);

  const [first, second] = await Promise.all([
    attachBrowser({ endpoint: upstream.info.endpoint, id: "daily-sim" }),
    attachBrowser({ endpoint: upstream.info.endpoint }),
  ]);
  expect(first.info.viaRelay).toBe(true);
  expect(second.info.viaRelay).toBe(true);
  expect(first.info.id).toBe(second.info.id);
  expect(first.info.endpoint).toBe(second.info.endpoint);
  expect(first.info.custody).toBe("attached");
  const sharedId = first.info.id;

  const [p1, p2] = await Promise.all([
    first.page({
      url: "data:text/html,<button id='b1' onclick=\"this.textContent='One'\">Btn1</button>",
    }),
    second.page({
      url: "data:text/html,<button id='b2' onclick=\"this.textContent='Two'\">Btn2</button>",
    }),
  ]);
  await new Promise((r) => setTimeout(r, 200));

  const [r1, r2] = await Promise.all([
    gestures(p1).click({ role: "button", name: "Btn1" }),
    gestures(p2).click({ role: "button", name: "Btn2" }),
  ]);
  expect(r1.outcome).toBe("done");
  expect(r2.outcome).toBe("done");
  expect(await p1.evaluate(() => document.getElementById("b1")?.textContent ?? "")).toBe("One");
  expect(await p2.evaluate(() => document.getElementById("b2")?.textContent ?? "")).toBe("Two");

  await first.disconnect();
  await second.disconnect();
  const listed = await listBrowsers();
  expect(listed.map((s) => s.id)).toContain(sharedId);

  const reconnected = await connectBrowser(sharedId);
  expect((await reconnected.targets()).length).toBeGreaterThanOrEqual(2);
  await reconnected.disconnect();

  await upstream.close();
  await new Promise((r) => setTimeout(r, 150));
  expect((await listBrowsers()).map((s) => s.id)).not.toContain(sharedId);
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
