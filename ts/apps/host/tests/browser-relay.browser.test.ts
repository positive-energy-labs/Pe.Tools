import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test } from "vite-plus/test";
import {
  attachBrowser,
  connectBrowser,
  gestures,
  listBrowsers,
  openBrowser,
  type BrowserSession,
} from "@pe/browser";
import { createBrowserRelay, type BrowserRelay } from "../src/browser-relay.ts";

let relay: BrowserRelay;
let server: Server;
let port: number;
let relayUrl: string;
const prevEnv = process.env.PE_BROWSER_RELAY_URL;
const ownedToClose: BrowserSession[] = [];
const tempDirs: string[] = [];

beforeAll(async () => {
  relay = createBrowserRelay();
  server = createServer((req, res) => relay.handleHttp(req, res, port));
  server.on("upgrade", (req, socket, head) => relay.handleUpgrade(req, socket, head, port));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Relay failed to bind");
  port = addr.port;
  relayUrl = `http://127.0.0.1:${port}`;
  process.env.PE_BROWSER_RELAY_URL = relayUrl;
});

afterEach(async () => {
  for (const s of ownedToClose.splice(0)) await s.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

afterAll(async () => {
  if (prevEnv === undefined) delete process.env.PE_BROWSER_RELAY_URL;
  else process.env.PE_BROWSER_RELAY_URL = prevEnv;
  await relay.closeAll();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

test("relay rejects cross-origin browser requests", async () => {
  const res = await fetch(`${relayUrl}/pe/browser/sessions`, {
    headers: { origin: "https://evil.example" },
  });
  expect(res.status).toBe(403);
});

test("relay holds ONE upstream WebSocket, deduplicates attaches, multiplexes two clients, and evicts on browser exit", async () => {
  const upstreamHome = await mkdtemp(join(tmpdir(), "pe-relay-upstream-"));
  tempDirs.push(upstreamHome);
  const upstream = await openBrowser({ mode: "headless", home: upstreamHome, direct: true });
  ownedToClose.push(upstream);

  // Simultaneous attaches to the same upstream endpoint share ONE upstream socket and deduplicate cleanly.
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

  // Two independent clients drive two different tabs concurrently through the single relay socket.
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

  // Disconnecting both clients keeps the relay session alive.
  await first.disconnect();
  await second.disconnect();
  const listed = await listBrowsers();
  expect(listed.map((s) => s.id)).toContain(sharedId);

  // Reconnecting via connectBrowser works with zero re-attach.
  const reconnected = await connectBrowser(sharedId);
  expect((await reconnected.targets()).length).toBeGreaterThanOrEqual(2);
  await reconnected.disconnect();

  // When the upstream browser exits, the relay immediately evicts the session (zero zombies).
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
      // Attaching to the owned browser's endpoint MUST yield `attached` custody (never inherit `owned`!)
      // and closing the attached view MUST NOT stop the owned browser.
      const attachedView = await attachBrowser({
        endpoint: session.info.upstreamEndpoint!,
        id: "attached-view",
      });
      expect(attachedView.info.custody).toBe("attached");
      expect(attachedView.info.id).toBe("attached-view");
      await attachedView.close();

      // Owned browser is still alive and serves a deterministic download!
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
    // Persistent profile directory survived close intact.
    expect(await readFile(join(persistentDir, "Local State"), "utf8")).toContain("{");
  } finally {
    dlServer.closeAllConnections();
    await new Promise<void>((r) => dlServer.close(() => r()));
  }
});
