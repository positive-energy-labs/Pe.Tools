import { reveal } from "@pe/host-contracts/credential-read";
import { serviceCredentials } from "@pe/host-contracts/node/service-credentials";

import { hostContextTokenPath } from "@pe/host-contracts/node/service-identity";
import { peDbFencePath } from "@pe/host-internal/sqlite";
import { peaAgentInstructions } from "@pe/mcps";
import { peRoutes } from "@pe/product-catalog/catalog";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vite-plus/test";
import WebSocket from "ws";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { PAGE_LIBRARY_SOURCES } from "../src/page-library-sources.ts";
import {
  claimsPeHttpPath,
  claimsPeWsPath,
  peaDroppedT3Tools,
  type T3PluginAuthResult,
} from "../src/plugin.ts";
import { createMockPluginServer, loadBundledPlugin, pluginBundlePath } from "./plugin-harness.ts";

const hostOwnership = resolveDesktopHostConfig();
const hostState = () => hostOwnership.stateTree();

const execFileAsync = promisify(execFile);
const pluginHostFixturePath = fileURLToPath(new URL("./fixtures/plugin-host.ts", import.meta.url));
const mcpProtocolVersion = "2025-11-25";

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
    "/pe/sign-in",
    "/pe/sign-in?next=%2Ffans",
    "/favicon.ico",
    "/call",
    "/captures/abc.png",
    "/schemas/settings/ducts.json",
    "/assets/index.js",
    "/families/readings",
    "/family/readings",
    "/schedules/readings",
    "/feed",
    "/feed?after=12",
    "/pe/reads/value",
    "/fans",
    "/duct-systems",
    "/duct-loss",
    "/settings/machine",
    "/crossing",
    "/crossing?pin=00000000-0000-4000-8000-000000000000",
    "/change-picture",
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
    // T3's own MCP door and home-screen icon share the listener; Pe claims neither.
    "/mcp",
    "/mcp/",
    "/apple-touch-icon.png",
    "/apple-touch-icon-precomposed.png",
    // Dot segments resolve before the claim: these are T3's paths, not Pe's.
    "/pe/../api/auth/session",
    "/pe/%2e%2e/api/auth/session",
    "/pe/%2E%2E%2Fapi/auth/session",
    // Encoded slashes never ride Pe: admission and routing would see different segments.
    "/pe/plugins/pod%2Fx",
    "/pe/plugins/pod%5cx",
    "/pe\\..\\api/auth/session",
    "/work/../../_t3/pair",
  ]) {
    expect(claimsPeHttpPath(path), `expected Pe NOT to claim ${path}`).toBe(false);
  }
  // Every declared Pe route rides the plugin: a route added to the contract is claimed or this fails.
  for (const [id, route] of Object.entries(peRoutes)) {
    // Commands carry no address of their own: they ride `/call`.
    if (!("path" in route)) continue;
    const path = route.path.replace(/:\w+/g, "x");
    expect(claimsPeHttpPath(path), `expected Pe to claim ${id} at ${path}`).toBe(true);
  }
  expect(claimsPeWsPath("/pe/bridge")).toBe(true);
  expect(claimsPeWsPath("/pe/bridge?token=1")).toBe(true);
  expect(claimsPeWsPath("/ws")).toBe(false);
  expect(claimsPeWsPath("/_t3/ws")).toBe(false);
});

test("bundled dev host serves every Page library from the checkout", async () => {
  expect(hostOwnership.lane).toBe("dev");
  const mod = await loadBundledPlugin();
  const harness = createMockPluginServer(() => ({ kind: "absent" }));
  await mod.default(harness.host);
  try {
    const { base } = await harness.listen();
    for (const name of Object.keys(PAGE_LIBRARY_SOURCES)) {
      const response = await fetch(`${base}/pages/${name}`);
      const body = await response.text();
      expect.soft(response.status, name).toBe(200);
      expect.soft(body.trim().length, name).toBeGreaterThan(0);
    }
  } finally {
    await harness.closeAll();
  }
}, 30_000);

test("bundled pe-plugin.mjs mounts on T3PluginHost, enforces S1/L4 remote & guest isolation, serves HTTP/MCP/WS, writes schemaVersion 3 receipt, handles /admin/shutdown, and closes DBs cleanly", async () => {
  const mod = await loadBundledPlugin();
  let authResult: T3PluginAuthResult = { kind: "absent" };
  const healthHeaders: Array<string | string[] | undefined> = [];
  const harness = createMockPluginServer((req) => {
    if (req.url === "/host/status") healthHeaders.push(req.headers["x-pe-service-token"]);
    return authResult;
  });
  let active = false;
  await mod.default({ ...harness.host, hasLiveRun: () => active });

  // `pea` rides beside `t3-code` in every provider session T3 opens, at Pe's one MCP path.
  expect(harness.mcpServers).toEqual([{ name: "pea", path: "/pe/mcp" }]);
  expect(harness.agents).toEqual([
    {
      instructions: peaAgentInstructions,
      claudeAutoCompactThreshold: 300_000,
      droppedT3Tools: peaDroppedT3Tools,
    },
  ]);
  expect(harness.httpHandlers.length).toBeGreaterThan(0);
  expect(harness.wsHandlers.length).toBeGreaterThan(0);
  expect(harness.listeningCbs.length).toBeGreaterThan(0);
  expect(harness.shutdownCbs.length).toBeGreaterThan(0);

  try {
    const { port, base } = await harness.listen();
    harness.fireListening(port);

    // 1. Verify exact schemaVersion 3 service receipt file is written on onListening.
    const receipt = await expect
      .poll(() =>
        serviceCredentials.readServiceFile(hostOwnership.rootPath, hostOwnership.serviceName),
      )
      .toMatchObject({
        schemaVersion: 3,
        port,
        pid: process.pid,
        health: "/host/status",
        processStartUtc: expect.any(String),
      });
    void receipt;
    const serviceFile = await serviceCredentials.readServiceFile(
      hostOwnership.rootPath,
      hostOwnership.serviceName,
    );
    expect(serviceFile).not.toBeNull();

    // 2. Direct loopback works cleanly without a T3 browser cookie (authResult.authenticated = false).
    const statusRes = await fetch(`${base}/host/status`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ serviceName: hostOwnership.serviceName });

    expect(statusRes.headers.has("x-pe-active-run")).toBe(false);
    active = true;
    const serviceHeaders = { "x-pe-service-token": reveal(serviceFile!.token) };
    healthHeaders.length = 0;
    for (const headers of [{}, { "x-pe-service-token": "invalid" }, serviceHeaders]) {
      const health = await fetch(`${base}/host/status`, { headers });
      expect(health.status).toBe(200);
      expect(health.headers.get("x-pe-active-run")).toBe("1");
      expect(await health.json()).toMatchObject({ serviceName: hostOwnership.serviceName });
    }
    active = false;
    expect(healthHeaders).toEqual([undefined, undefined, undefined]);
    for (const route of ["/pe/features", "/host/status/", "/host/status?peRuntimeService=other"]) {
      const refused = await fetch(base + route, { headers: serviceHeaders });
      expect(refused.status).toBe(403);
      await refused.body?.cancel();
    }
    for (const key of ["pod.list", "pod.capture"]) {
      const denied = await fetch(`${base}/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key }),
      });
      expect(denied.status).toBe(401);
      expect(denied.headers.get("x-pe-refusal")).toBe("context.missing");
    }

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

    // P22: aperture.gateway stays readable via settings.tiers.read (firm/user) while generic
    // settings.tiers.write refuses it so PUT /pe/aperture remains the single write owner.
    const tokenPath = hostContextTokenPath(hostOwnership.rootPath, hostOwnership.serviceName);
    await expect.poll(() => existsSync(tokenPath)).toBe(true);
    const humanHeaders = {
      "content-type": "application/json",
      "x-pe-context": readFileSync(tokenPath, "utf8"),
    };
    for (const headers of [humanHeaders, serviceHeaders]) {
      const route = headers === humanHeaders ? "/call" : "/admin/shutdown";
      const result = await fetch(base + route, {
        method: "POST",
        headers: { ...headers, "x-pe-runtime-service": "wrong-runtime" },
      });
      expect(result.status).toBe(403);
      expect(result.headers.get("x-pe-refusal")).toBe("runtime.owner-mismatch");
    }
    expect(harness.shutdownRequested).toBe(0);
    const apertureTiersRead = await fetch(`${base}/call`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ key: "settings.tiers.read", request: { owner: "aperture" } }),
    });
    expect(apertureTiersRead.status).toBe(200);
    const readTiersBody = (await apertureTiersRead.json()) as {
      tiers?: Array<{ tier: string }>;
    };
    expect(readTiersBody.tiers?.map((t) => t.tier)).toEqual(
      expect.arrayContaining(["firm", "user"]),
    );
    const apertureActionId = "aperture-tiers-write-refused";
    await fetch(`${base}/actions`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        id: apertureActionId,
        key: "settings.tiers.write",
        target: { kind: "host" },
        input: {
          owner: "aperture",
          tier: "user",
          path: ["gateway"],
          value: "https://bypass.example.ts.net",
          expectedSha256: null,
        },
      }),
    });
    const [apertureRefused] = (await (
      await fetch(`${base}/actions?id=${apertureActionId}&wait=5000`, { headers: humanHeaders })
    ).json()) as Array<{ state?: string; notDispatched?: boolean; error?: string }>;
    expect(apertureRefused).toMatchObject({
      state: "failed",
      notDispatched: true,
      error: expect.stringContaining("PUT /pe/aperture"),
    });

    // The one change door (ADR 0067, Contract 3) rides the plugin: the `/feed?after=<seq>` SSE
    // stream answers with its first frame, and `POST /pe/reads/value` answers a snapshot with host deps.
    const feed = await fetch(`${base}/feed?after=0`);
    expect(feed.status).toBe(200);
    expect(feed.headers.get("content-type")).toContain("text/event-stream");
    const feedReader = feed.body!.getReader();
    expect(new TextDecoder().decode((await feedReader.read()).value)).toContain("event: ");
    await feedReader.cancel();
    // The machine publishes shortly after boot; until then the door answers a named refusal.
    await expect
      .poll(async () => {
        const reading = await fetch(`${base}/pe/reads/value`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ read: "host.resource", args: { kind: "machine" } }),
        });
        return { status: reading.status, ...((await reading.json()) as object) };
      })
      .toMatchObject({ status: 200, deps: expect.arrayContaining(["machine"]) });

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
    authResult = { kind: "absent" };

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
      { "x-forwarded-port": "443" },
      { "x-real-ip": "100.64.0.5" },
      { via: "1.1 tailscale" },
      { "tailscale-user-login": "someone@example.com" },
    ];
    for (const header of forwardingProbes) {
      const spoofedStatus = await fetch(`${base}/host/status`, { headers: header });
      expect(spoofedStatus.status).toBe(401);
      await spoofedStatus.body?.cancel();
      const spoofedFind = await fetch(`${base}/find`, { headers: header });
      expect(spoofedFind.status).toBe(401);
      await spoofedFind.body?.cancel();
    }
    // A loopback peer that names another host is not the local person (DNS rebinding).
    const typed = {
      host: `localhost:${port}`,
      accept: "text/html",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "none",
      "sec-fetch-dest": "document",
    };
    for (const path of ["/", "/fans?place=example"]) {
      const redirect = await raw(port, path, typed);
      expect(redirect.status).toBe(303);
      expect(redirect.headers.location).toBe(`http://127.0.0.1:${port}${path}`);
      expect(redirect.headers["set-cookie"]).toBeUndefined();
    }
    for (const headers of [
      { ...typed, "sec-fetch-dest": "iframe" },
      { ...typed, "sec-fetch-site": "cross-site" },
      { ...typed, "x-forwarded-for": "127.0.0.1" },
      { ...typed, host: `pe.example:${port}` },
    ]) {
      expect((await raw(port, "/", headers)).status).toBe(401);
    }
    expect((await raw(port, "/host/status", typed)).status).toBe(401);
    for (const name of [`localhost:${port}`, `[::1]:${port}`, `pe.example:${port}`]) {
      expect((await raw(port, "/host/status", { host: name })).status, name).toBe(401);
      expect((await raw(port, "/find", { host: name })).status, name).toBe(401);
    }

    // 5. S1: a Guest Share visitor, or a credential T3 rejected -> 403 on all Pe surfaces.
    for (const deniedAuth of [
      { kind: "authenticated", role: "guest" },
      { kind: "rejected" },
    ] as const) {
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

    // 5b. A paired client reads Pe and nothing else: no MCP session, no write, no browser context.
    authResult = { kind: "authenticated", role: "client" };
    const clientStatus = await fetch(`${base}/host/status`, { headers: remoteHeaders });
    expect(clientStatus.status).toBe(200);
    await clientStatus.body?.cancel();
    const clientPage = await fetch(`${base}/fans`, {
      headers: { ...remoteHeaders, "sec-fetch-mode": "navigate", "sec-fetch-site": "none" },
    });
    expect(clientPage.headers.get("set-cookie")).toBeNull();
    await clientPage.body?.cancel();
    const clientMcp = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, ...remoteHeaders },
      body: mcpInitBody,
    });
    expect(clientMcp.status).toBe(403);
    await clientMcp.body?.cancel();
    const clientActions = await fetch(`${base}/actions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...remoteHeaders },
      body: JSON.stringify({}),
    });
    expect(clientActions.status).toBe(403);
    await clientActions.body?.cancel();
    const clientShutdown = await fetch(`${base}/admin/shutdown`, {
      method: "POST",
      headers: { ...remoteHeaders, "x-pe-service-token": reveal(serviceFile!.token) },
    });
    expect(clientShutdown.status).toBe(403);
    await clientShutdown.body?.cancel();
    expect(harness.shutdownRequested).toBe(0);

    // 6. S1: Remote owner -> 200 on /pe/mcp & 101 on WS /pe/bridge,
    //    while /admin/shutdown stays 403 (never promoted to principal: { kind: "local" }).
    authResult = { kind: "authenticated", role: "owner", sessionKind: "tailnet" };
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
    authResult = { kind: "authenticated", role: "owner" };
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

    // 10. Pe has released its receipt before the outer server is asked to leave.
    expect(
      await serviceCredentials.readServiceFile(hostOwnership.rootPath, hostOwnership.serviceName),
    ).toBeNull();
    // The database files remain readable after shutdown, in WAL mode.
    const peDbPath = join(hostState().directory("host", hostOwnership.serviceName).path, "pe.db");
    const cacheDbPath = join(
      hostState().directory("host", hostOwnership.serviceName, "cache").path,
      "cache.db",
    );
    expect(existsSync(peDbPath)).toBe(true);
    expect(existsSync(peDbFencePath(peDbPath))).toBe(true);
    expect(existsSync(`${peDbPath}.epoch`)).toBe(false);
    expect(existsSync(cacheDbPath)).toBe(true);

    // 11. Fire onShutdown and prove clean release of service receipt + WAL DB handles.
    await harness.closeAll();

    expect(
      await serviceCredentials.readServiceFile(hostOwnership.rootPath, hostOwnership.serviceName),
    ).toBeNull();
    for (const dbPath of [peDbPath, cacheDbPath]) {
      const check = new DatabaseSync(dbPath);
      try {
        if (dbPath === peDbPath) {
          expect(
            check
              .prepare(
                "SELECT json_extract(payload_json, '$.body.counters.claimAttempts') AS attempts FROM host_fact WHERE json_extract(payload_json, '$.body.event') = 'app_boot'",
              )
              .all(),
          ).toEqual([{ attempts: 1 }]);
        }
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
  const harness = createMockPluginServer(() => ({ kind: "absent" }));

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
  const incumbent = await serviceCredentials.claimServiceHost(tempRoot, {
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

      const { testPluginHost } = await import(pathToFileURL(process.env.TEST_PLUGIN_HOST_FIXTURE).href);
      const pluginUrl = pathToFileURL(process.env.TEST_PLUGIN_PATH).href;
      const tempRoot = process.env.PE_HOST_RUNTIME_ROOT;
      const mod = await import(pluginUrl);

      const httpHandlers = [];
      const listeningCbs = [];
      const shutdownCbs = [];
      let shutdownRequested = 0;

      await mod.default(testPluginHost({
        registerHttpHandler: (h) => httpHandlers.push(h),
        onListening: (cb) => listeningCbs.push(cb),
        onShutdown: (cb) => shutdownCbs.push(cb),
        requestShutdown: () => { shutdownRequested += 1; },
      }));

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
          TEST_PLUGIN_HOST_FIXTURE: pluginHostFixturePath,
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
    const recorded = await serviceCredentials.readServiceFile(tempRoot, hostOwnership.serviceName);
    expect(recorded?.port).toBe(49999);
    const db = new DatabaseSync(
      join(tempRoot, "state", "host", hostOwnership.serviceName, "pe.db"),
      { readOnly: true },
    );
    try {
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS boots FROM host_fact WHERE json_extract(payload_json, '$.body.event') = 'app_boot'",
          )
          .get(),
      ).toMatchObject({ boots: 0 });
    } finally {
      db.close();
    }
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

      const { testPluginHost } = await import(pathToFileURL(process.env.TEST_PLUGIN_HOST_FIXTURE).href);
      const pluginUrl = pathToFileURL(process.env.TEST_PLUGIN_PATH).href;
      const tempRoot = process.env.PE_HOST_RUNTIME_ROOT;
      const serviceName = process.env.TEST_SERVICE_NAME;
      const mod = await import(pluginUrl);

      let errorMessage = null;
      try {
        await mod.default(testPluginHost());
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
          TEST_PLUGIN_HOST_FIXTURE: pluginHostFixturePath,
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

/** One raw request: Node's client lets a test name its own Host and never follows a redirect. */
function raw(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("the sign-in door hands T3's owner session only to the local person's own page load", async () => {
  const mod = await loadBundledPlugin();
  let authResult: T3PluginAuthResult = { kind: "absent" };
  const harness = createMockPluginServer(() => authResult);
  const cookie = "t3_session=owner-session; Path=/; HttpOnly; SameSite=Strict";
  harness.desktop.cookies = [cookie];
  await mod.default(harness.host);
  try {
    const { port } = await harness.listen();
    harness.fireListening(port);
    const navigate = {
      accept: "text/html",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "navigate",
    };

    // The local person: a same-origin (or typed) navigation on the direct loopback.
    for (const site of ["same-origin", "none"]) {
      const admitted = await raw(port, "/pe/sign-in", { ...navigate, "sec-fetch-site": site });
      expect(admitted).toMatchObject({
        status: 303,
        headers: {
          location: "/_t3/?embed=pea",
          "cache-control": "no-store",
          "set-cookie": [cookie],
        },
        body: "",
      });
      expect(admitted.headers["x-pe-refusal"]).toBeUndefined();
    }
    const withOrigin = await raw(port, "/pe/sign-in?next=%2Ffans", {
      ...navigate,
      origin: `http://127.0.0.1:${port}`,
    });
    expect(withOrigin).toMatchObject({ status: 303, headers: { location: "/fans" } });
    expect(withOrigin.headers["set-cookie"]).toEqual([cookie]);
    const issued = harness.desktop.issued;

    // Every other caller lands on the same page with no session, and pairs there.
    const refused: Array<[string, Record<string, string>]> = [
      ["cross-site navigation", { ...navigate, "sec-fetch-site": "cross-site" }],
      ["same-site navigation", { ...navigate, "sec-fetch-site": "same-site" }],
      ["no fetch metadata", {}],
      ["a subresource, not a navigation", { ...navigate, "sec-fetch-mode": "cors" }],
      ["another origin", { ...navigate, origin: "http://evil.example" }],
      ["a null origin", { ...navigate, origin: "null" }],
      ["localhost (rebinding name)", { ...navigate, host: `localhost:${port}` }],
      ["a LAN name", { ...navigate, host: `pe.example:${port}` }],
      ["x-forwarded-for", { ...navigate, "x-forwarded-for": "100.64.0.5" }],
      ["x-forwarded-host", { ...navigate, "x-forwarded-host": "pe.example" }],
      ["x-forwarded-port", { ...navigate, "x-forwarded-port": "443" }],
      ["x-real-ip", { ...navigate, "x-real-ip": "100.64.0.5" }],
      ["via", { ...navigate, via: "1.1 proxy" }],
      ["forwarded", { ...navigate, forwarded: "for=100.64.0.5" }],
      ["tailscale serve", { ...navigate, "tailscale-user-login": "someone@example.com" }],
    ];
    for (const [why, headers] of refused) {
      const answer = await raw(port, "/pe/sign-in", headers);
      expect(answer.status, why).toBe(303);
      expect(answer.headers["set-cookie"], why).toBeUndefined();
      expect(answer.headers["x-pe-refusal"], why).toBe("sign-in.not-local");
      expect(answer.headers.location, why).toBe("/_t3/?embed=pea");
      expect(answer.body, why).toBe("");
    }
    expect((await raw(port, "/pe/sign-in", navigate, "POST")).status).toBe(405);
    expect(harness.desktop.issued).toBe(issued);

    // `next` lands only on this origin: never another site, never the door again.
    for (const [next, landing] of [
      ["//evil.example/x", "/_t3/?embed=pea"],
      ["/\\evil.example", "/_t3/?embed=pea"],
      ["https://evil.example", "/_t3/?embed=pea"],
      ["/pe/sign-in?next=/fans", "/_t3/?embed=pea"],
      ["/_t3/", "/_t3/"],
      ["/fans?pin=1", "/fans?pin=1"],
    ] as const) {
      const answer = await raw(port, `/pe/sign-in?next=${encodeURIComponent(next)}`, navigate);
      expect(answer.headers.location, next).toBe(landing);
    }

    // A request already holding an owner session gets nothing new minted.
    authResult = { kind: "authenticated", role: "owner" };
    const held = harness.desktop.issued;
    expect((await raw(port, "/pe/sign-in", navigate)).headers["set-cookie"]).toBeUndefined();
    expect(harness.desktop.issued).toBe(held);

    // A stale T3 credential on the local person's page load re-enters through the door; anything
    // else it presents is refused, never read as the anonymous local person (P15).
    authResult = { kind: "rejected" };
    expect(await raw(port, "/fans", navigate)).toMatchObject({
      status: 303,
      headers: { location: "/pe/sign-in?next=%2Ffans" },
    });
    expect((await raw(port, "/pe/features")).status).toBe(403);
    expect(
      (await raw(port, "/fans", { ...navigate, "x-forwarded-for": "100.64.0.5" })).status,
    ).toBe(403);
  } finally {
    await harness.closeAll();
  }
}, 30_000);

test("a T3 thread bearer at /pe/mcp is Pea on its live turn; without one an MCP client stays external", async () => {
  const mod = await loadBundledPlugin();
  const harness = createMockPluginServer(() => ({ kind: "absent" }));
  harness.mcpSessions.set("thread-bearer", {
    thread: "T",
    turn: "R1",
    stopRequested: false,
    ancestors: [],
    initiatingRole: "owner",
  });
  await mod.default(harness.host);
  try {
    const { port, base } = await harness.listen();
    harness.fireListening(port);
    const mcp = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    const init = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: mcpProtocolVersion,
        capabilities: {},
        clientInfo: { name: "t3-provider", version: "1.0.0" },
      },
    });
    const post = (headers: Record<string, string>, body = init) =>
      fetch(`${base}/pe/mcp`, { method: "POST", headers: { ...mcp, ...headers }, body });
    const bearer = { authorization: "Bearer thread-bearer" };

    // Refused: a bearer T3 does not know, a forwarded one, one a browser presents.
    const unknown = await post({ authorization: "Bearer forged" });
    expect(unknown.status).toBe(401);
    expect(unknown.headers.get("x-pe-refusal")).toBe("context.unknown");
    await unknown.body?.cancel();
    const forwarded = await post({ ...bearer, "x-forwarded-for": "100.64.0.5" });
    expect(forwarded.status).toBe(403);
    expect(forwarded.headers.get("x-pe-refusal")).toBe("identity.local-only");
    await forwarded.body?.cancel();
    const browser = await post({ ...bearer, origin: base, "sec-fetch-site": "same-origin" });
    expect(browser.status).toBe(403);
    expect(browser.headers.get("x-pe-refusal")).toBe("context.unknown");
    await browser.body?.cancel();
    // `/mcp` is T3's: Pe never answers it, with or without a bearer.
    const t3Mcp = await fetch(`${base}/mcp`, { method: "POST", headers: { ...mcp, ...bearer } });
    expect(await t3Mcp.json()).toEqual({ owner: "t3-host", url: "/mcp" });

    // Admitted: one session per thread, reused as T3 moves the thread's live turn.
    const opened = await post(bearer);
    expect(opened.status).toBe(200);
    const session = opened.headers.get("mcp-session-id")!;
    expect(session).toBeTruthy();
    await opened.body?.cancel();
    const inSession = {
      ...bearer,
      "mcp-session-id": session,
      "mcp-protocol-version": mcpProtocolVersion,
    };
    const list = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" });
    expect((await post(inSession, list(2))).status).toBe(200);
    harness.mcpSessions.set("thread-bearer", {
      thread: "T",
      turn: "R2",
      stopRequested: false,
      ancestors: [],
      initiatingRole: "owner",
    });
    expect((await post(inSession, list(3))).status).toBe(200);
    // What Pea files is stamped with T3's thread and the turn live when it arrived (R2 now),
    // and MCP tool execution dispatches IN-PROCESS (`InProcDoor`, P-009) with zero loopback HTTP hops.
    let loopbackFeedbackHits = 0;
    const observeLoopbackHop = (req: { url?: string }) => {
      if (req.url === "/pe/agent-feedback") loopbackFeedbackHits += 1;
    };
    harness.server.on("request", observeLoopbackHop);
    const filed = await post(
      inSession,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "pe_feedback",
          arguments: { surface: "plugin-test", expected: "stamped", observed: "stamped" },
        },
      }),
    );
    harness.server.off("request", observeLoopbackHop);
    const filedText = ((await filed.json()) as { result: { content: Array<{ text: string }> } })
      .result.content[0]!.text;
    const feedbackId = (JSON.parse(filedText) as { feedbackId: string }).feedbackId;
    expect(loopbackFeedbackHits).toBe(0);
    const unknownCtx = await fetch(`${base}/pe/agent-feedback`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pe-context": "forged-or-retired-context-token",
      },
      body: JSON.stringify({ surface: "replay-probe", expected: "refused", observed: "replayed" }),
    });
    expect(unknownCtx.status).toBe(403);
    expect(unknownCtx.headers.get("x-pe-refusal")).toBe("context.unknown");
    await unknownCtx.body?.cancel();
    const db = new DatabaseSync(
      join(hostState().directory("host", hostOwnership.serviceName).path, "pe.db"),
      { readOnly: true },
    );
    try {
      const row = db
        .prepare("select value from kv where ns = 'agent-feedback' and key = ?")
        .get(feedbackId) as { value: string };
      expect(JSON.parse(row.value)).toMatchObject({
        callerKind: "pea",
        threadId: "T",
        turnId: "R2",
      });
    } finally {
      db.close();
    }
    // Client-initiated turn on the same thread/session stays read-only: tools/list & pe_find work,
    // while Pea writes (pe_feedback, POST /actions) are refused 403.
    harness.mcpSessions.set("thread-bearer", {
      thread: "T",
      turn: "R3",
      stopRequested: false,
      ancestors: [],
      initiatingRole: "client",
    });
    expect((await post(inSession, list(30))).status).toBe(200);
    const clientFeedback = await post(
      inSession,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "pe_feedback",
          arguments: { surface: "plugin-test", expected: "refused", observed: "client-turn" },
        },
      }),
    );
    expect(clientFeedback.status).toBe(200);
    const clientFeedbackPayload = (await clientFeedback.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(clientFeedbackPayload.result?.isError).toBe(true);
    const clientDirectWrite = await fetch(`${base}/actions`, {
      method: "POST",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ id: "client-turn-write", key: "pod.list", target: { kind: "host" } }),
    });
    expect(clientDirectWrite.status).toBe(403);
    await clientDirectWrite.body?.cancel();

    // Guest-initiated turn is refused 403 at /pe/mcp outright.
    harness.mcpSessions.set("thread-bearer", {
      thread: "T",
      turn: "R4",
      stopRequested: false,
      ancestors: [],
      initiatingRole: "guest",
    });
    const guestTurn = await post(inSession, list(32));
    expect(guestTurn.status).toBe(403);
    expect(guestTurn.headers.get("x-pe-refusal")).toBe("identity.host");
    await guestTurn.body?.cancel();

    // Concurrent overlapping hops on the same MCP session pin their own turn without drifting
    // or mutating shared session state: hop A (R5) and hop B (R6) stamp R5 and R6 respectively.
    harness.mcpSessions.set("thread-bearer", {
      thread: "T",
      turn: "R5",
      stopRequested: false,
      ancestors: [],
      initiatingRole: "owner",
    });
    let hopAResolved!: () => void;
    const hopAStarted = new Promise<void>((resolve) => {
      hopAResolved = resolve;
    });
    const origResolve = harness.host.resolveMcpSession;
    let callsSeen = 0;
    harness.host.resolveMcpSession = async (b) => {
      const res = await origResolve(b);
      if (b === "thread-bearer" && res?.turn === "R5" && callsSeen === 0) {
        callsSeen++;
        hopAResolved();
      }
      return res;
    };
    const hopA = post(
      inSession,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "pe_feedback",
          arguments: { surface: "overlap-test", expected: "R5", observed: "R5" },
        },
      }),
    );
    await hopAStarted;
    harness.mcpSessions.set("thread-bearer", {
      thread: "T",
      turn: "R6",
      stopRequested: false,
      ancestors: [],
      initiatingRole: "owner",
    });
    const hopB = post(
      inSession,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "pe_feedback",
          arguments: { surface: "overlap-test", expected: "R6", observed: "R6" },
        },
      }),
    );
    const [resA, resB] = await Promise.all([hopA, hopB]);
    harness.host.resolveMcpSession = origResolve;
    const idA = (
      JSON.parse(
        ((await resA.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!
          .text,
      ) as { feedbackId: string }
    ).feedbackId;
    const idB = (
      JSON.parse(
        ((await resB.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!
          .text,
      ) as { feedbackId: string }
    ).feedbackId;
    const overlapDb = new DatabaseSync(
      join(hostState().directory("host", hostOwnership.serviceName).path, "pe.db"),
      { readOnly: true },
    );
    try {
      const rowA = overlapDb
        .prepare("select value from kv where ns = 'agent-feedback' and key = ?")
        .get(idA) as { value: string };
      const rowB = overlapDb
        .prepare("select value from kv where ns = 'agent-feedback' and key = ?")
        .get(idB) as { value: string };
      expect(JSON.parse(rowA.value)).toMatchObject({
        callerKind: "pea",
        threadId: "T",
        turnId: "R5",
      });
      expect(JSON.parse(rowB.value)).toMatchObject({
        callerKind: "pea",
        threadId: "T",
        turnId: "R6",
      });
    } finally {
      overlapDb.close();
    }

    // Another thread's bearer cannot ride this thread's session.
    harness.mcpSessions.set("other-bearer", {
      thread: "U",
      turn: "R9",
      stopRequested: false,
      ancestors: [],
      initiatingRole: "owner",
    });
    const stolen = await post({ ...inSession, authorization: "Bearer other-bearer" }, list(4));
    expect(stolen.status).toBe(403);
    await stolen.body?.cancel();
    // An engine on an older MCP version still connects; a version the SDK does not know is refused.
    const older = (protocolVersion: string) =>
      JSON.stringify({
        ...JSON.parse(init),
        params: { ...JSON.parse(init).params, protocolVersion },
      });
    const oldEngine = await post({ authorization: "Bearer other-bearer" }, older("2025-06-18"));
    expect(oldEngine.status).toBe(200);
    expect(await oldEngine.json()).toHaveProperty("result.protocolVersion", "2025-06-18");
    const unknownVersion = await post(
      { authorization: "Bearer other-bearer" },
      older("1999-01-01"),
    );
    expect(unknownVersion.status).toBe(400);
    await unknownVersion.body?.cancel();
    // T3 ended the thread: its bearer resolves to nothing and the session refuses.
    harness.mcpSessions.delete("thread-bearer");
    expect((await post(inSession, list(5))).status).toBe(401);
  } finally {
    await harness.closeAll();
  }
}, 30_000);
