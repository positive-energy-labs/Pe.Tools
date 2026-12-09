import { readServiceFile } from "@pe/host-contracts/pe-service";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { expect, test } from "vite-plus/test";
import WebSocket, { WebSocketServer } from "ws";
import { hostOwnership, hostState } from "../src/host-ownership.ts";
import { claimsPeHttpPath, claimsPeWsPath, type T3PluginHost } from "../src/plugin.ts";

const pluginBundlePath = resolve(import.meta.dirname, "../dist/pe-plugin.mjs");
const mcpProtocolVersion = "2025-11-25";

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

test("dynamically imported built pe-plugin.mjs mounts on T3PluginHost, serves HTTP/MCP/WS, writes schemaVersion 3 receipt, and closes pe.db + cache.db cleanly", async () => {
  expect(
    existsSync(pluginBundlePath),
    `Run 'pnpm --dir ts --filter @pe/host build:plugin' before testing (${pluginBundlePath})`,
  ).toBe(true);

  const mod = (await import(pathToFileURL(pluginBundlePath).href)) as {
    default: (host: T3PluginHost) => Promise<void> | void;
  };
  expect(typeof mod.default).toBe("function");

  const httpHandlers: Array<(req: IncomingMessage, res: ServerResponse) => boolean> = [];
  const wsHandlers: Array<(req: IncomingMessage, socket: Duplex, head: Buffer) => boolean> = [];
  const listeningCbs: Array<(info: { host: string; port: number }) => void> = [];
  const shutdownCbs: Array<() => void | Promise<void>> = [];
  const authSeen: string[] = [];
  let allowAuth = true;

  const host: T3PluginHost = {
    registerHttpHandler: (handler) => void httpHandlers.push(handler),
    registerWsUpgrade: (handler) => void wsHandlers.push(handler),
    authenticateRequest: async (req) => {
      authSeen.push(req.url ?? "");
      return allowAuth;
    },
    onListening: (cb) => void listeningCbs.push(cb),
    onShutdown: (cb) => void shutdownCbs.push(cb),
  };

  // Mount the built plugin bundle onto a plain Node http.Server via T3PluginHost.
  await mod.default(host);

  expect(httpHandlers.length).toBeGreaterThan(0);
  expect(wsHandlers.length).toBeGreaterThan(0);
  expect(listeningCbs.length).toBeGreaterThan(0);
  expect(shutdownCbs.length).toBeGreaterThan(0);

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

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Expected TCP loopback address");
    const port = address.port;
    const base = `http://127.0.0.1:${port}`;

    for (const cb of listeningCbs) cb({ host: "127.0.0.1", port });

    // 1. Verify exact schemaVersion 3 service receipt file is written on onListening.
    await expect
      .poll(() => readServiceFile(hostOwnership.rootPath, hostOwnership.serviceName))
      .toMatchObject({
        schemaVersion: 3,
        port,
        pid: process.pid,
        health: "/host/status",
        processStartUtc: expect.any(String),
      });

    // 2. Verify /host/status and /find serve directly without blocking.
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
    const warmMs = performance.now() - t0;
    expect(warmMs).toBeLessThan(500);

    // 3. Verify T3 paths fall through untouched (explicit prefix ownership).
    for (const t3Path of ["/_t3/health", "/api/threads", "/pair", "/.well-known/t3/info"]) {
      const res = await fetch(`${base}${t3Path}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ owner: "t3-host", url: t3Path });
    }

    // 4. Verify T3PluginHost.authenticateRequest gates protected Pe API routes.
    allowAuth = false;
    const denied = await fetch(`${base}/pe/features`);
    expect(denied.status).toBe(403);
    await denied.body?.cancel();
    // /host/status and /find remain directly accessible even while auth denies protected APIs.
    expect((await fetch(`${base}/host/status`)).status).toBe(200);
    expect((await fetch(`${base}/find`)).status).toBe(200);
    allowAuth = true;
    const features = await fetch(`${base}/pe/features`);
    expect(features.status).toBe(200);
    expect(authSeen).toContain("/pe/features");

    // 5. Verify real @pe/mcps at /pe/mcp: initialize, tools/list, live host API call, session enforcement.
    const mcpHeaders = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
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
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: mcpProtocolVersion,
          capabilities: {},
          clientInfo: { name: "plugin-proof", version: "1.0.0" },
        },
      }),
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

    // Live host API call through real @pe/mcps (hits live /pe/capabilities on the same plugin server).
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

    // 6. Verify WS /pe/bridge streams real RevitBridge snapshot + ping/pong, while /ws hits T3.
    const bridgeWs = new WebSocket(`ws://127.0.0.1:${port}/pe/bridge`);
    const firstBridgeMsg = await new Promise<string>((resolve, reject) => {
      bridgeWs.once("message", (data) => resolve(String(data)));
      bridgeWs.once("error", reject);
    });
    expect(JSON.parse(firstBridgeMsg)).toMatchObject({
      type: "bridge.snapshot",
      sessions: expect.any(Array),
    });
    const pongPromise = new Promise<string>((resolve, reject) => {
      bridgeWs.once("message", (data) => resolve(String(data)));
      bridgeWs.once("error", reject);
    });
    bridgeWs.send(JSON.stringify({ type: "ping" }));
    expect(JSON.parse(await pongPromise)).toEqual({ type: "pong" });
    bridgeWs.close();

    const t3Ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const firstT3Msg = await new Promise<string>((resolve, reject) => {
      t3Ws.once("message", (data) => resolve(String(data)));
      t3Ws.once("error", reject);
    });
    expect(JSON.parse(firstT3Msg)).toEqual({ owner: "t3-ws" });
    t3Ws.close();

    // 7. Verify pe.db and cache.db are genuinely open in WAL mode under host state.
    const peDbPath = join(hostState().directory("host", hostOwnership.serviceName).path, "pe.db");
    const cacheDbPath = join(
      hostState().directory("host", hostOwnership.serviceName, "cache").path,
      "cache.db",
    );
    expect(existsSync(peDbPath)).toBe(true);
    expect(existsSync(`${peDbPath}.epoch`)).toBe(true);
    expect(existsSync(cacheDbPath)).toBe(true);

    // 8. Fire onShutdown and prove clean release of service receipt + WAL DB handles.
    await closeAll();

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
    await closeAll();
  }
}, 30_000);
