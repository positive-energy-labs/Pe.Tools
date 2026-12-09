import { reveal } from "@pe/host-contracts/credential-read";
import { readServiceFile } from "@pe/host-contracts/pe-service";
import { claimServiceHost } from "@pe/host-contracts/pe-service-host";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vite-plus/test";
import WebSocket, { WebSocketServer } from "ws";
import { hostOwnership, hostState } from "../src/host-ownership.ts";
import {
  claimsPeHttpPath,
  claimsPeWsPath,
  type T3PluginAuthResult,
  type T3PluginHost,
} from "../src/plugin.ts";

const execFileAsync = promisify(execFile);
const pluginBundlePath = resolve(import.meta.dirname, "../dist/pe-plugin.mjs");
const mcpProtocolVersion = "2025-11-25";

type PluginModule = {
  default: (host: T3PluginHost) => Promise<void> | void;
};

let cachedPluginModule: Promise<PluginModule> | undefined;
function loadBundledPlugin(): Promise<PluginModule> {
  expect(
    existsSync(pluginBundlePath),
    `Run 'pnpm --dir ts --filter @pe/host build:plugin' before testing (${pluginBundlePath})`,
  ).toBe(true);
  cachedPluginModule ??= import(pathToFileURL(pluginBundlePath).href).then((mod) => {
    expect(typeof (mod as PluginModule).default).toBe("function");
    return mod as PluginModule;
  });
  return cachedPluginModule;
}

function createMockPluginServer(getAuth: (req: IncomingMessage) => T3PluginAuthResult) {
  const httpHandlers: Array<(req: IncomingMessage, res: ServerResponse) => boolean> = [];
  const wsHandlers: Array<(req: IncomingMessage, socket: Duplex, head: Buffer) => boolean> = [];
  const listeningCbs: Array<(info: { host: string; port: number }) => void> = [];
  const shutdownCbs: Array<() => void | Promise<void>> = [];
  const authSeen: string[] = [];
  let shutdownRequested = 0;

  const host: T3PluginHost = {
    registerHttpHandler: (handler) => void httpHandlers.push(handler),
    registerWsUpgrade: (handler) => void wsHandlers.push(handler),
    authenticateRequest: async (req) => {
      authSeen.push(req.url ?? "");
      return getAuth(req);
    },
    onListening: (cb) => void listeningCbs.push(cb),
    onShutdown: (cb) => void shutdownCbs.push(cb),
    requestShutdown: () => {
      shutdownRequested += 1;
    },
  };

  const t3Wss = new WebSocketServer({ noServer: true });
  t3Wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ owner: "t3-ws" }));
  });

  const server = createServer((req, res) => {
    for (const handler of httpHandlers) {
      if (handler(req, res)) return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ owner: "t3-host", url: req.url }));
  });
  server.on("upgrade", (req, socket, head) => {
    for (const handler of wsHandlers) {
      if (handler(req, socket, head)) return;
    }
    if (req.url === "/ws") {
      t3Wss.handleUpgrade(req, socket, head, (ws) => t3Wss.emit("connection", ws, req));
      return;
    }
    socket.destroy();
  });

  let shutdownDone = false;
  const closeAll = async () => {
    if (shutdownDone) return;
    shutdownDone = true;
    for (const cb of shutdownCbs) await cb();
    for (const client of t3Wss.clients) client.terminate();
    await new Promise<void>((resolve) => t3Wss.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    host,
    server,
    httpHandlers,
    wsHandlers,
    listeningCbs,
    shutdownCbs,
    authSeen,
    get shutdownRequested() {
      return shutdownRequested;
    },
    async listen() {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Expected TCP loopback address");
      return { port: address.port, base: `http://127.0.0.1:${address.port}` };
    },
    fireListening(port: number) {
      for (const cb of listeningCbs) cb({ host: "127.0.0.1", port });
    },
    closeAll,
  };
}

function probeWs(
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number; ws?: WebSocket; firstMessage?: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.once("unexpected-response", (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    ws.once("message", (data) => {
      if (settled) return;
      settled = true;
      resolve({ status: 101, ws, firstMessage: String(data) });
    });
    ws.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

test("explicit prefix ownership claims Pe routes and never intercepts T3 routes", () => {
  for (const path of [
    "/",
    "/find",
    "/find?q=duct",
    "/host/status",
    "/host/install",
    "/pe/mcp",
    "/pe/bridge",
    "/pe/features",
    "/pe/capabilities",
    "/work/fans",
    "/pages/demo/index.html",
    "/admin/shutdown",
    "/actions",
    "/mcp",
    "/call",
    "/captures/abc.png",
    "/schemas/settings/ducts.json",
    "/assets/index.js",
    "/families/readings",
    "/family/readings",
    "/schedules/readings",
    "/feed",
    "/fans",
    "/duct-systems",
    "/duct-loss",
    "/settings/machine",
  ]) {
    expect(claimsPeHttpPath(path), `expected Pe to claim ${path}`).toBe(true);
  }
  for (const path of [
    "/_t3/health",
    "/_t3/api/threads",
    "/api/health",
    "/api/threads",
    "/ws",
    "/pair",
    "/.well-known/t3/config",
    "/unknown-host-endpoint",
  ]) {
    expect(claimsPeHttpPath(path), `expected Pe NOT to claim ${path}`).toBe(false);
  }
  expect(claimsPeWsPath("/pe/bridge")).toBe(true);
  expect(claimsPeWsPath("/pe/bridge?token=1")).toBe(true);
  expect(claimsPeWsPath("/ws")).toBe(false);
  expect(claimsPeWsPath("/_t3/ws")).toBe(false);
});

test("bundled pe-plugin.mjs mounts on T3PluginHost, enforces S1/L4 remote & guest isolation, serves HTTP/MCP/WS, writes schemaVersion 3 receipt, handles /admin/shutdown, and closes DBs cleanly", async () => {
  const mod = await loadBundledPlugin();
  let authResult: T3PluginAuthResult = { authenticated: false };
  const harness = createMockPluginServer(() => authResult);

  await mod.default(harness.host);

  expect(harness.httpHandlers.length).toBeGreaterThan(0);
  expect(harness.wsHandlers.length).toBeGreaterThan(0);
  expect(harness.listeningCbs.length).toBeGreaterThan(0);
  expect(harness.shutdownCbs.length).toBeGreaterThan(0);

  try {
    const { port, base } = await harness.listen();
    harness.fireListening(port);

    // 1. Verify exact schemaVersion 3 service receipt file is written on onListening.
    const receipt = await expect
      .poll(() => readServiceFile(hostOwnership.rootPath, hostOwnership.serviceName))
      .toMatchObject({
        schemaVersion: 3,
        port,
        pid: process.pid,
        health: "/host/status",
        processStartUtc: expect.any(String),
      });
    void receipt;
    const serviceFile = await readServiceFile(hostOwnership.rootPath, hostOwnership.serviceName);
    expect(serviceFile).not.toBeNull();

    // 2. Direct loopback works cleanly without a T3 browser cookie (authResult.authenticated = false).
    const statusRes = await fetch(`${base}/host/status`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ serviceName: hostOwnership.serviceName });

    const coldFind = await fetch(`${base}/find`);
    expect(coldFind.status).toBe(200);
    expect(coldFind.headers.get("content-type")).toContain("text/html");
    await coldFind.text();

    const t0 = performance.now();
    const warmStatus = await fetch(`${base}/host/status`);
    expect(warmStatus.status).toBe(200);
    await warmStatus.body?.cancel();
    const warmFind = await fetch(`${base}/find`);
    expect(warmFind.status).toBe(200);
    await warmFind.text();
    expect(performance.now() - t0).toBeLessThan(500);

    // Local Pe.App / CLI / MCP loopback callback succeeds even when T3 returns unauthenticated.
    const localFeatures = await fetch(`${base}/pe/features`);
    expect(localFeatures.status).toBe(200);
    await localFeatures.body?.cancel();

    // 3. Verify T3 paths fall through untouched (explicit prefix ownership).
    for (const t3Path of ["/_t3/health", "/api/threads", "/pair", "/.well-known/t3/info"]) {
      const res = await fetch(`${base}${t3Path}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ owner: "t3-host", url: t3Path });
    }

    // 4. S1 + L4: Remote / forwarded unauthenticated caller -> 401 on /pe/mcp, /call, WS /pe/bridge, /find, /host/status.
    const mcpHeaders = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    const mcpInitBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: mcpProtocolVersion,
        capabilities: {},
        clientInfo: { name: "plugin-proof", version: "1.0.0" },
      },
    });
    const remoteHeaders = { "x-forwarded-for": "100.64.0.5" };
    authResult = { authenticated: false };

    const unauthMcp = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, ...remoteHeaders },
      body: mcpInitBody,
    });
    expect(unauthMcp.status).toBe(401);
    await unauthMcp.body?.cancel();

    const unauthCall = await fetch(`${base}/call`, {
      method: "POST",
      headers: { "content-type": "application/json", ...remoteHeaders },
      body: JSON.stringify({ key: "pod.list" }),
    });
    expect(unauthCall.status).toBe(401);
    await unauthCall.body?.cancel();

    const unauthWs = await probeWs(`ws://127.0.0.1:${port}/pe/bridge`, remoteHeaders);
    expect(unauthWs.status).toBe(401);

    // L4: Spoofed forwarding headers on loopback /find & /host/status without owner auth are rejected.
    const forwardingProbes: ReadonlyArray<Record<string, string>> = [
      { "x-forwarded-for": "100.64.0.5" },
      { "x-forwarded-host": "evil.example" },
      { "x-forwarded-proto": "https" },
      { forwarded: "for=100.64.0.5" },
    ];
    for (const header of forwardingProbes) {
      const spoofedStatus = await fetch(`${base}/host/status`, { headers: header });
      expect(spoofedStatus.status).toBe(401);
      await spoofedStatus.body?.cancel();
      const spoofedFind = await fetch(`${base}/find`, { headers: header });
      expect(spoofedFind.status).toBe(401);
      await spoofedFind.body?.cancel();
    }

    // 5. S1: Remote Guest Share ({ authenticated: true, role: "guest" }) -> 403 on all Pe surfaces.
    for (const deniedAuth of [
      { authenticated: true, role: "guest" as const },
      { authenticated: true, role: "client" as const },
      { authenticated: true },
    ]) {
      authResult = deniedAuth;
      const guestMcp = await fetch(`${base}/pe/mcp`, {
        method: "POST",
        headers: { ...mcpHeaders, ...remoteHeaders },
        body: mcpInitBody,
      });
      expect(guestMcp.status).toBe(403);
      await guestMcp.body?.cancel();

      const guestCall = await fetch(`${base}/call`, {
        method: "POST",
        headers: { "content-type": "application/json", ...remoteHeaders },
        body: JSON.stringify({ key: "pod.list" }),
      });
      expect(guestCall.status).toBe(403);
      await guestCall.body?.cancel();

      const guestActions = await fetch(`${base}/actions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...remoteHeaders },
        body: JSON.stringify({}),
      });
      expect(guestActions.status).toBe(403);
      await guestActions.body?.cancel();

      const guestShutdown = await fetch(`${base}/admin/shutdown`, {
        method: "POST",
        headers: {
          ...remoteHeaders,
          "x-pe-service-token": reveal(serviceFile!.token),
        },
      });
      expect(guestShutdown.status).toBe(403);
      await guestShutdown.body?.cancel();
      expect(harness.shutdownRequested).toBe(0);

      const guestWs = await probeWs(`ws://127.0.0.1:${port}/pe/bridge`, remoteHeaders);
      expect(guestWs.status).toBe(403);

      const guestFind = await fetch(`${base}/find`, { headers: remoteHeaders });
      expect(guestFind.status).toBe(403);
      await guestFind.body?.cancel();

      const guestStatus = await fetch(`${base}/host/status`, { headers: remoteHeaders });
      expect(guestStatus.status).toBe(403);
      await guestStatus.body?.cancel();
    }

    // 6. S1: Remote owner ({ authenticated: true, role: "owner" }) -> 200 on /pe/mcp & 101 on WS /pe/bridge,
    //    while /admin/shutdown stays 403 (never promoted to principal: { kind: "local" }).
    authResult = { authenticated: true, role: "owner", sessionKind: "tailnet" };
    const remoteInitRes = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, ...remoteHeaders },
      body: mcpInitBody,
    });
    expect(remoteInitRes.status).toBe(200);
    const remoteSessionId = remoteInitRes.headers.get("mcp-session-id");
    expect(remoteSessionId).toBeTruthy();

    const remoteWs = await probeWs(`ws://127.0.0.1:${port}/pe/bridge`, remoteHeaders);
    expect(remoteWs.status).toBe(101);
    expect(JSON.parse(remoteWs.firstMessage!)).toMatchObject({
      type: "bridge.snapshot",
      sessions: expect.any(Array),
    });
    remoteWs.ws!.close();

    const remoteAdmin = await fetch(`${base}/admin/shutdown`, {
      method: "POST",
      headers: {
        ...remoteHeaders,
        "x-pe-service-token": reveal(serviceFile!.token),
      },
    });
    expect(remoteAdmin.status).toBe(403);
    await remoteAdmin.body?.cancel();
    expect(harness.shutdownRequested).toBe(0);

    // 7. Verify real @pe/mcps on direct loopback: session enforcement, tools/list, live pe_find call.
    authResult = { authenticated: true, role: "owner" };
    const noSession = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(noSession.status).toBe(400);

    const bogusSession = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, "mcp-session-id": "nonexistent-session-id" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(bogusSession.status).toBe(404);

    const initRes = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: mcpInitBody,
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    const sessionHeaders = {
      ...mcpHeaders,
      "mcp-session-id": sessionId!,
      "mcp-protocol-version": mcpProtocolVersion,
    };
    const notified = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notified.status).toBe(202);

    const toolsRes = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(toolsRes.status).toBe(200);
    const toolsJson = (await toolsRes.json()) as {
      result?: { tools?: Array<{ name: string }> };
    };
    const toolNames = toolsJson.result?.tools?.map((t) => t.name) ?? [];
    expect(toolNames).toContain("pe_read");
    expect(toolNames).toContain("pe_find");

    const findCall = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "pe_find", arguments: {} },
      }),
    });
    expect(findCall.status).toBe(200);
    const findPayload = (await findCall.json()) as { result?: { isError?: boolean } };
    expect(findPayload.result?.isError).not.toBe(true);

    // 8. Verify WS /pe/bridge streams real RevitBridge snapshot + ping/pong, while /ws hits T3.
    const bridgeProbe = await probeWs(`ws://127.0.0.1:${port}/pe/bridge`);
    expect(bridgeProbe.status).toBe(101);
    expect(JSON.parse(bridgeProbe.firstMessage!)).toMatchObject({
      type: "bridge.snapshot",
      sessions: expect.any(Array),
    });
    const pongPromise = new Promise<string>((resolve, reject) => {
      bridgeProbe.ws!.once("message", (data) => resolve(String(data)));
      bridgeProbe.ws!.once("error", reject);
    });
    bridgeProbe.ws!.send(JSON.stringify({ type: "ping" }));
    expect(JSON.parse(await pongPromise)).toEqual({ type: "pong" });
    bridgeProbe.ws!.close();

    const t3Probe = await probeWs(`ws://127.0.0.1:${port}/ws`);
    expect(t3Probe.status).toBe(101);
    expect(JSON.parse(t3Probe.firstMessage!)).toEqual({ owner: "t3-ws" });
    t3Probe.ws!.close();

    // 9. S2: POST /admin/shutdown refuses without token, and invokes host.requestShutdown() with token.
    const missingTokenShutdown = await fetch(`${base}/admin/shutdown`, { method: "POST" });
    expect(missingTokenShutdown.status).toBe(403);
    await missingTokenShutdown.body?.cancel();
    expect(harness.shutdownRequested).toBe(0);

    const authorizedShutdown = await fetch(`${base}/admin/shutdown`, {
      method: "POST",
      headers: { "x-pe-service-token": reveal(serviceFile!.token) },
    });
    expect(authorizedShutdown.status).toBe(200);
    expect(await authorizedShutdown.json()).toMatchObject({ shuttingDown: true });
    await expect.poll(() => harness.shutdownRequested).toBe(1);

    // 10. Verify pe.db and cache.db are genuinely open in WAL mode under host state.
    const peDbPath = join(hostState().directory("host", hostOwnership.serviceName).path, "pe.db");
    const cacheDbPath = join(
      hostState().directory("host", hostOwnership.serviceName, "cache").path,
      "cache.db",
    );
    expect(existsSync(peDbPath)).toBe(true);
    expect(existsSync(`${peDbPath}.epoch`)).toBe(true);
    expect(existsSync(cacheDbPath)).toBe(true);

    // 11. Fire onShutdown and prove clean release of service receipt + WAL DB handles.
    await harness.closeAll();

    expect(await readServiceFile(hostOwnership.rootPath, hostOwnership.serviceName)).toBeNull();
    for (const dbPath of [peDbPath, cacheDbPath]) {
      const check = new DatabaseSync(dbPath);
      try {
        const mode = check.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
        expect(mode.journal_mode.toLowerCase()).toBe("wal");
      } finally {
        check.close();
      }
    }
  } finally {
    await harness.closeAll();
  }
}, 30_000);

test("S2 + L5: POST /admin/shutdown before onListening does not hang and invokes host.requestShutdown()", async () => {
  const mod = await loadBundledPlugin();
  const harness = createMockPluginServer(() => ({ authenticated: false }));

  await mod.default(harness.host);
  try {
    const { base } = await harness.listen();
    // Deliberately do NOT invoke harness.fireListening(port) — service claim has not started yet.
    const res = await fetch(`${base}/admin/shutdown`, {
      method: "POST",
      signal: AbortSignal.timeout(3_000),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ shuttingDown: true });
    await expect.poll(() => harness.shutdownRequested).toBe(1);
  } finally {
    await harness.closeAll();
  }
}, 15_000);

test("S2: refused service claim stops serving immediately, closes DB handles, and invokes host.requestShutdown()", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pe-plugin-claim-refused-"));
  const incumbent = await claimServiceHost(tempRoot, {
    name: hostOwnership.serviceName,
    lane: "dev",
    version: "dev",
    port: 49999,
    executablePath: process.execPath,
    sourceRoot: hostOwnership.sourceRoot ?? undefined,
    shutdown: "/admin/shutdown",
    health: "/host/status",
    policy: { evicts: [] },
  });
  expect(incumbent.claimed).toBe(true);
  if (!incumbent.claimed) throw Error("Expected incumbent claim to succeed");

  try {
    const script = `
      import { createServer } from "node:http";
      import { once } from "node:events";
      import { readdirSync, readlinkSync } from "node:fs";
      import { pathToFileURL } from "node:url";

      const pluginUrl = pathToFileURL(process.env.TEST_PLUGIN_PATH).href;
      const tempRoot = process.env.PE_HOST_RUNTIME_ROOT;
      const mod = await import(pluginUrl);

      const httpHandlers = [];
      const listeningCbs = [];
      const shutdownCbs = [];
      let shutdownRequested = 0;

      await mod.default({
        registerHttpHandler: (h) => httpHandlers.push(h),
        registerWsUpgrade: () => {},
        authenticateRequest: async () => ({ authenticated: true, role: "owner" }),
        onListening: (cb) => listeningCbs.push(cb),
        onShutdown: (cb) => shutdownCbs.push(cb),
        requestShutdown: () => { shutdownRequested += 1; },
      });

      const server = createServer((req, res) => {
        for (const h of httpHandlers) if (h(req, res)) return;
        res.writeHead(200).end("t3");
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = server.address().port;
      for (const cb of listeningCbs) cb({ host: "127.0.0.1", port });

      const deadline = Date.now() + 10_000;
      while (shutdownRequested === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }

      const statusRes = await fetch("http://127.0.0.1:" + port + "/host/status");
      const status = statusRes.status;
      await statusRes.body?.cancel();

      const openDbFds = process.platform === "linux"
        ? readdirSync("/proc/self/fd").flatMap((fd) => {
            try {
              const target = readlinkSync("/proc/self/fd/" + fd);
              return target.startsWith(tempRoot) && (target.includes("pe.db") || target.includes("cache.db"))
                ? [target]
                : [];
            } catch {
              return [];
            }
          })
        : [];

      for (const cb of shutdownCbs) await cb();
      server.closeAllConnections();
      await new Promise((r) => server.close(() => r()));
      console.log(JSON.stringify({ shutdownRequested, status, openDbFds }));
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        env: {
          ...process.env,
          TEST_PLUGIN_PATH: pluginBundlePath,
          PE_HOST_RUNTIME_ROOT: tempRoot,
          PE_HOST_LANE: "dev",
          T3CODE_PLUGIN_ENTRY: pluginBundlePath,
        },
        timeout: 15_000,
      },
    );
    const lastLine = stdout.trim().split(/\r?\n/).at(-1)!;
    const outcome = JSON.parse(lastLine) as {
      shutdownRequested: number;
      status: number;
      openDbFds: string[];
    };
    expect(outcome.shutdownRequested).toBe(1);
    expect(outcome.status).toBe(503);
    expect(outcome.openDbFds).toEqual([]);

    // Incumbent service file remains completely untouched.
    const recorded = await readServiceFile(tempRoot, hostOwnership.serviceName);
    expect(recorded?.port).toBe(49999);
  } finally {
    await incumbent.handle.release();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}, 20_000);

test("L1: boot error closes pe.db and cache.db handles cleanly so temp dir deletes cleanly", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pe-plugin-boot-error-"));
  try {
    const script = `
      import { existsSync, readdirSync, readlinkSync, rmSync } from "node:fs";
      import { join } from "node:path";
      import { pathToFileURL } from "node:url";

      const pluginUrl = pathToFileURL(process.env.TEST_PLUGIN_PATH).href;
      const tempRoot = process.env.PE_HOST_RUNTIME_ROOT;
      const serviceName = process.env.TEST_SERVICE_NAME;
      const mod = await import(pluginUrl);

      let errorMessage = null;
      try {
        await mod.default({
          registerHttpHandler: () => {},
          registerWsUpgrade: () => {},
          authenticateRequest: async () => ({ authenticated: true, role: "owner" }),
          onListening: () => {},
          onShutdown: () => {},
          requestShutdown: () => {},
        });
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
      }

      const peDbExisted = existsSync(join(tempRoot, "state", "host", serviceName, "pe.db"));
      const cacheDbExisted = existsSync(join(tempRoot, "state", "host", serviceName, "cache", "cache.db"));
      const openFds = process.platform === "linux"
        ? readdirSync("/proc/self/fd").flatMap((fd) => {
            try {
              const target = readlinkSync("/proc/self/fd/" + fd);
              return target.startsWith(tempRoot) ? [target] : [];
            } catch {
              return [];
            }
          })
        : [];
      rmSync(tempRoot, { recursive: true, force: true });
      const deletedCleanly = !existsSync(tempRoot);
      console.log(JSON.stringify({ errorMessage, peDbExisted, cacheDbExisted, openFds, deletedCleanly }));
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        env: {
          ...process.env,
          TEST_PLUGIN_PATH: pluginBundlePath,
          TEST_SERVICE_NAME: hostOwnership.serviceName,
          PE_HOST_RUNTIME_ROOT: tempRoot,
          PE_HOST_LANE: "dev",
          T3CODE_PLUGIN_ENTRY: pluginBundlePath,
          // Triggers a deterministic boot throw in makeCallRoute AFTER pe.db and cache.db open.
          PE_TOOLS_CALL_FORWARD: "http://127.0.0.1:19999",
        },
        timeout: 15_000,
      },
    );
    const lastLine = stdout.trim().split(/\r?\n/).at(-1)!;
    const outcome = JSON.parse(lastLine) as {
      errorMessage: string | null;
      peDbExisted: boolean;
      cacheDbExisted: boolean;
      openFds: string[];
      deletedCleanly: boolean;
    };
    expect(outcome.errorMessage).toMatch(/Host forwarding is disabled/);
    expect(outcome.peDbExisted).toBe(true);
    expect(outcome.cacheDbExisted).toBe(true);
    expect(outcome.openFds).toEqual([]);
    expect(outcome.deletedCleanly).toBe(true);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}, 20_000);
