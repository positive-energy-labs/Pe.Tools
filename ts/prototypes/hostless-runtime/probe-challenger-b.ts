import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBrowser } from "@pe/browser";

const OUT_DIR =
  process.env.T2_OUT_DIR ||
  "/home/pe/.t3/worktrees/Pe.Tools/t3-1b528381-6d718786eaccefe3/.artifacts/runs/raze-lab-20261219/t2-runtime";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimal real RFC 6455 WebSocket + HTTP loopback endpoint acting as a direct Revit bridge target. */
async function startDirectBridgeTarget() {
  const token = randomBytes(16).toString("hex");
  const wsObservedOrigins: string[] = [];
  const wsObservedHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const upgradedSockets = new Set<import("node:stream").Duplex>();

  const server = createServer((req, res) => {
    if (req.url === "/status-no-cors") {
      // Matches real Pe.Revit.Sdk loopback bridge (no CORS headers)
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, mode: "no-cors" }));
      return;
    }
    if (req.url === "/status-wildcard-cors") {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          // Deliberately omits X-Pe-Bridge-Token to prove preflight rejection of custom auth header
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
      });
      res.end(JSON.stringify({ ok: true, mode: "wildcard-cors" }));
      return;
    }
    res.writeHead(404).end();
  });

  server.on("upgrade", (req, socket) => {
    upgradedSockets.add(socket);
    socket.once("close", () => upgradedSockets.delete(socket));
    wsObservedOrigins.push(String(req.headers.origin ?? "(absent)"));
    wsObservedHeaders.push({
      origin: req.headers.origin,
      protocol: req.headers["sec-websocket-protocol"],
      hasBridgeTokenHeader: req.headers["x-pe-bridge-token"] ? "yes" : "no",
    });
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    const payload = Buffer.from(
      JSON.stringify({ ok: true, via: "direct-ws", seenOrigin: req.headers.origin ?? null }),
    );
    const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    socket.write(frame);
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    token,
    wsObservedOrigins,
    wsObservedHeaders,
    close: async () => {
      for (const s of upgradedSockets) s.destroy();
      upgradedSockets.clear();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** Tiny localhost server serving the identical probe page for direct side-by-side comparison. */
async function startLocalhostComparisonServer(dir: string) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    try {
      const body = await readFile(join(dir, rel));
      const ct = rel.endsWith(".html")
        ? "text/html; charset=utf-8"
        : rel.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : "application/json";
      res.writeHead(200, { "content-type": ct, "cache-control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const PROBE_CLIENT_JS = `
window.__classicLoaded = true;
window.runAllProbes = async function(port, token) {
  async function safe(fn, timeoutMs = 1500) {
    try {
      const value = await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, rej) => setTimeout(() => rej(new Error("Timed out after " + timeoutMs + "ms")), timeoutMs)),
      ]);
      return { ok: true, value };
    } catch (err) {
      return {
        ok: false,
        name: err && err.name ? err.name : typeof err,
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  const fetchSibling = await safe(async () => {
    const r = await fetch("./settings.json");
    return { status: r.status, body: await r.json() };
  });

  const fetchBridgeNoCors = await safe(async () => {
    const r = await fetch("http://127.0.0.1:" + port + "/status-no-cors");
    return { status: r.status, body: await r.json() };
  });

  const fetchBridgeWildcardNoCustomHeader = await safe(async () => {
    const r = await fetch("http://127.0.0.1:" + port + "/status-wildcard-cors");
    return { status: r.status, body: await r.json() };
  });

  const fetchBridgeWithTokenHeader = await safe(async () => {
    const r = await fetch("http://127.0.0.1:" + port + "/status-wildcard-cors", {
      headers: { "X-Pe-Bridge-Token": token },
    });
    return { status: r.status, body: await r.json() };
  });

  const wsDirectBridge = await safe(() => new Promise((resolveWs, rejectWs) => {
    const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws");
    const timer = setTimeout(() => { ws.close(); rejectWs(new Error("WebSocket timeout")); }, 1500);
    ws.onmessage = (ev) => { clearTimeout(timer); ws.close(); resolveWs(JSON.parse(String(ev.data))); };
    ws.onerror = () => { clearTimeout(timer); rejectWs(new Error("WebSocket error")); };
  }));

  const opfs = await safe(async () => {
    const dir = await navigator.storage.getDirectory();
    const fh = await dir.getFileHandle("probe.txt", { create: true });
    const w = await fh.createWritable();
    await w.write("opfs-ok");
    await w.close();
    const txt = await (await fh.getFile()).text();
    return { writable: true, readBack: txt };
  });

  const localStorageProbe = await safe(() => {
    localStorage.setItem("pe_probe", "v1");
    return localStorage.getItem("pe_probe");
  });

  const serviceWorkerProbe = await safe(async () => {
    if (!("serviceWorker" in navigator)) throw new Error("navigator.serviceWorker unavailable");
    const reg = await navigator.serviceWorker.register("./sw.js");
    await reg.unregister();
    return { registered: true };
  });

  const fsaWithoutGesture = await safe(async () => {
    if (typeof window.showDirectoryPicker !== "function") {
      throw new Error("showDirectoryPicker not exposed on window");
    }
    await window.showDirectoryPicker();
    return { picked: true };
  });

  return {
    locationHref: location.href,
    origin: window.origin,
    isSecureContext: window.isSecureContext,
    classicScriptLoaded: Boolean(window.__classicLoaded),
    esModuleScriptLoaded: Boolean(window.__esmLoaded),
    apisExposed: {
      showDirectoryPicker: typeof window.showDirectoryPicker === "function",
      showOpenFilePicker: typeof window.showOpenFilePicker === "function",
      FileSystemObserver: typeof window.FileSystemObserver === "function",
      BroadcastChannel: typeof BroadcastChannel === "function",
      SharedWorker: typeof SharedWorker === "function",
      cryptoSubtle: Boolean(globalThis.crypto && globalThis.crypto.subtle),
    },
    fetchSibling,
    fetchBridgeNoCors,
    fetchBridgeWildcardNoCustomHeader,
    fetchBridgeWithTokenHeader,
    wsDirectBridge,
    opfs,
    localStorageProbe,
    serviceWorkerProbe,
    fsaWithoutGesture,
  };
};
window.setupMultiTabListener = function() {
  window.__bcReceived = [];
  window.__storageReceived = [];
  try {
    const bc = new BroadcastChannel("pe-t2-multi-tab");
    bc.onmessage = (ev) => window.__bcReceived.push(ev.data);
    window.__bc = bc;
  } catch (e) {
    window.__bcError = String(e);
  }
  window.addEventListener("storage", (ev) => {
    window.__storageReceived.push({ key: ev.key, newValue: ev.newValue });
  });
  return { ok: true };
};
window.sendMultiTabPing = function() {
  const res = {};
  try {
    const bc = new BroadcastChannel("pe-t2-multi-tab");
    bc.postMessage({ from: "tab2", seq: 1 });
    res.bcSent = true;
  } catch (e) {
    res.bcSent = false;
    res.bcError = String(e);
  }
  try {
    localStorage.setItem("pe_tab2_ping", String(Date.now()));
    res.localStorageSet = true;
  } catch (e) {
    res.localStorageSet = false;
    res.localStorageError = String(e);
  }
  return res;
};
window.readMultiTabState = function() {
  return {
    bcError: window.__bcError ?? null,
    bcReceived: window.__bcReceived ?? [],
    storageReceived: window.__storageReceived ?? [],
  };
};
`;

async function runOriginProbe(
  browser: Awaited<ReturnType<typeof openBrowser>>,
  url: string,
  bridgePort: number,
  bridgeToken: string,
  screenshotPath?: string,
) {
  const tab1 = await browser.page();
  const tab2 = await browser.page();
  const consoleErrors: string[] = [];
  const networkFailures: Array<{ blockedReason: string; errorText?: string }> = [];

  try {
    tab1.subscribe(({ method, params }) => {
      if (method === "Log.entryAdded") {
        const entry = (params as { entry?: { level?: string; text?: string } })?.entry;
        if (entry?.level === "error" && entry.text) consoleErrors.push(entry.text);
      }
      if (method === "Runtime.consoleAPICalled") {
        const p = params as {
          type?: string;
          args?: Array<{ value?: unknown; description?: unknown }>;
        };
        if (p.type === "error") {
          consoleErrors.push(
            (p.args ?? []).map((a) => String(a.value ?? a.description ?? "")).join(" "),
          );
        }
      }
      if (method === "Network.loadingFailed") {
        const p = params as { errorText?: string; blockedReason?: string };
        networkFailures.push({
          blockedReason: p.blockedReason ?? "failed",
          errorText: p.errorText,
        });
      }
    });

    await tab1.send("Runtime.enable");
    await tab1.send("Log.enable");
    await tab1.send("Network.enable");
    await tab1.send("Emulation.setDeviceMetricsOverride", {
      width: 1100,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await tab2.send("Runtime.enable");

    const nav1 = await tab1.send("Page.navigate", { url });
    assert.equal(nav1.errorText, undefined);
    const nav2 = await tab2.send("Page.navigate", { url });
    assert.equal(nav2.errorText, undefined);
    await pause(600);

    console.log("  calling tab1.evaluate...");
    const singleTabProbes = await tab1.evaluate(
      (args: { port: number; token: string }) =>
        (
          window as unknown as { runAllProbes: (p: number, t: string) => Promise<unknown> }
        ).runAllProbes(args.port, args.token),
      { port: bridgePort, token: bridgeToken },
    );
    console.log("  singleTabProbes done!");

    // Multi-tab sharing test: BroadcastChannel + storage event from Tab 2 -> Tab 1
    await tab1.evaluate(() =>
      (window as unknown as { setupMultiTabListener: () => unknown }).setupMultiTabListener(),
    );
    const tab2SendResult = await tab2.evaluate(() =>
      (window as unknown as { sendMultiTabPing: () => unknown }).sendMultiTabPing(),
    );
    await pause(250);
    const multiTabResult = await tab1.evaluate(() =>
      (window as unknown as { readMultiTabState: () => unknown }).readMultiTabState(),
    );

    if (screenshotPath) {
      await tab1.evaluate(
        (summary: unknown) => {
          const pre = document.getElementById("probe-results");
          if (pre) pre.textContent = JSON.stringify(summary, null, 2);
          return true;
        },
        {
          singleTabProbes,
          tab2SendResult,
          multiTabResult,
          consoleErrors: consoleErrors.slice(0, 8),
        },
      );
      await pause(100);
      const shot = (await tab1.send("Page.captureScreenshot", { format: "png" })) as {
        data: string;
      };
      await writeFile(screenshotPath, Buffer.from(shot.data, "base64"));
    }

    return {
      singleTabProbes,
      multiTab: { tab2SendResult, tab1Observed: multiTabResult },
      consoleErrors,
      networkFailures,
    };
  } finally {
    await tab2.release();
    await tab1.release();
  }
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const root = await mkdtemp(join(tmpdir(), "pe-t2-chB-"));
  const siteDir = join(root, "site");
  await mkdir(siteDir, { recursive: true });

  await writeFile(
    join(siteDir, "settings.json"),
    JSON.stringify({ ductVelMaxFpm: 1500, source: "local-disk" }),
  );
  await writeFile(join(siteDir, "classic.js"), PROBE_CLIENT_JS);
  await writeFile(join(siteDir, "app.js"), "window.__esmLoaded = true;\nexport const ok = true;\n");
  await writeFile(join(siteDir, "sw.js"), "self.addEventListener('fetch', () => {});\n");
  await writeFile(
    join(siteDir, "index.html"),
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Challenger B — Static / Host-Free Chromium Probe</title>
  <style>
    body { font-family: ui-monospace, monospace; background: #0f172a; color: #e2e8f0; padding: 20px; font-size: 11px; }
    h1 { font-size: 15px; color: #38bdf8; margin-top: 0; }
    pre { background: #1e293b; padding: 12px; border-radius: 6px; white-space: pre-wrap; }
  </style>
  <script src="./classic.js"></script>
  <script type="module" src="./app.js"></script>
</head>
<body>
  <h1>Challenger B: Chromium Security Model Probe (file:// vs http://127.0.0.1)</h1>
  <pre id="probe-results">running probes...</pre>
</body>
</html>`,
  );

  const bridge = await startDirectBridgeTarget();
  const localhostSrv = await startLocalhostComparisonServer(siteDir);
  const browser = await openBrowser({ mode: "headless", home: join(root, "chromium") });

  try {
    console.log(
      "=== Part 3: Probing Challenger B (file:// vs http://127.0.0.1 in Real Chromium) ===",
    );
    const fileUrl = pathToFileURL(join(siteDir, "index.html")).href;
    const fileShot = join(OUT_DIR, "challenger-b-file-probe.png");

    console.log("  probing file:// origin...");
    const fileOriginResults = await runOriginProbe(
      browser,
      fileUrl,
      bridge.port,
      bridge.token,
      fileShot,
    );
    console.log("  probing http://127.0.0.1 origin...");
    const localhostResults = await runOriginProbe(
      browser,
      `${localhostSrv.origin}/`,
      bridge.port,
      bridge.token,
    );

    const report = {
      measuredAt: new Date().toISOString(),
      chromiumProbeFiles: ["index.html", "classic.js", "app.js (ESM)", "settings.json", "sw.js"],
      fileOrigin: fileOriginResults,
      localhost127Comparison: localhostResults,
      bridgeWsServerObservations: {
        originsSeen: bridge.wsObservedOrigins,
        headersSeen: bridge.wsObservedHeaders,
      },
      screenshotPath: fileShot,
    };

    const outPath = join(OUT_DIR, "challenger-b.json");
    await writeFile(outPath, JSON.stringify(report, null, 2) + "\n");
    console.log("Wrote Challenger B probe results to", outPath);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
    await localhostSrv.close();
    await bridge.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
