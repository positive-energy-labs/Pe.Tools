import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import type { T3PluginMcpClientAuthResult } from "../src/local/plugin-types.ts";
import registerPePlugin from "../src/plugin.ts";
import {
  bindT3Sharing,
  createShareCode,
  revokeShareClient,
  setShareEnabled,
  shareStatus,
  type T3ShareStatus,
  type T3Sharing,
} from "../src/share-service.ts";
import { createMockPluginServer } from "./plugin-harness.ts";

const REMOTE_HOST = "demo-pur10-11.taila03488.ts.net";
const REMOTE_HEADERS = {
  host: REMOTE_HOST,
  "x-forwarded-host": REMOTE_HOST,
  "x-forwarded-proto": "https",
  "x-forwarded-for": "100.89.159.35",
};

let stateDir: string;
let serveEnv: string | undefined;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "pe-share-"));
  serveEnv = process.env.T3CODE_TAILSCALE_SERVE;
  delete process.env.T3CODE_TAILSCALE_SERVE;
});
afterEach(() => {
  if (serveEnv === undefined) delete process.env.T3CODE_TAILSCALE_SERVE;
  else process.env.T3CODE_TAILSCALE_SERVE = serveEnv;
  rmSync(stateDir, { recursive: true, force: true });
});

function fakeSharing(initial: T3ShareStatus) {
  let status = initial;
  const created: Array<{ label?: string; access: string }> = [];
  const sharing: T3Sharing = {
    status: async () => status,
    createCode: async (input) => {
      created.push(input);
      return { code: "ABCD-1234", expiresAt: "2030-01-01T00:00:00.000Z" };
    },
    revoke: async (id) => {
      const before = status.clients.length;
      status = { ...status, clients: status.clients.filter((client) => client.id !== id) };
      return status.clients.length < before;
    },
  };
  return { sharing, created, set: (next: T3ShareStatus) => (status = next) };
}

const client = {
  id: "c1",
  label: "My laptop",
  access: "read-only",
  subject: "mcp-client",
  issuedAt: "2030-01-01T00:00:00.000Z",
  expiresAt: "2030-02-01T00:00:00.000Z",
  lastConnectedAt: null,
  peerLink: false,
} as const;

test("marker file toggles enabled and restartRequired follows the live serve state", async () => {
  const fake = fakeSharing({ tailscaleServeEnabled: false, tailscaleUrl: null, clients: [] });
  const unbind = bindT3Sharing(fake.sharing);
  try {
    expect(await shareStatus(stateDir)).toMatchObject({
      t3: true,
      enabled: false,
      active: false,
      restartRequired: false,
      mcpUrl: null,
    });
    const on = await setShareEnabled(stateDir, { enabled: true });
    expect(existsSync(join(stateDir, "tailscale-serve.enabled"))).toBe(true);
    expect(on).toMatchObject({ enabled: true, active: false, restartRequired: true });
    fake.set({
      tailscaleServeEnabled: true,
      tailscaleUrl: "https://box.taila03488.ts.net",
      clients: [client],
    });
    expect(await shareStatus(stateDir)).toMatchObject({
      enabled: true,
      active: true,
      restartRequired: false,
      tailscaleUrl: "https://box.taila03488.ts.net",
      mcpUrl: "https://box.taila03488.ts.net/pe/mcp",
      clients: [client],
    });
    const off = await setShareEnabled(stateDir, { enabled: false });
    expect(existsSync(join(stateDir, "tailscale-serve.enabled"))).toBe(false);
    expect(off).toMatchObject({ enabled: false, active: true, restartRequired: true });
    process.env.T3CODE_TAILSCALE_SERVE = "true";
    expect(await shareStatus(stateDir)).toMatchObject({ enabled: true, restartRequired: false });
  } finally {
    unbind();
  }
});

test("without T3 the status is honest and codes are refused", async () => {
  expect(await shareStatus(stateDir)).toMatchObject({ t3: false, active: false, clients: [] });
  expect(await createShareCode({ access: "full-access" })).toMatchObject({
    refused: true,
    status: 503,
  });
});

test("createCode and revoke go through T3 and validate input", async () => {
  const fake = fakeSharing({
    tailscaleServeEnabled: true,
    tailscaleUrl: "https://box.taila03488.ts.net",
    clients: [client],
  });
  const unbind = bindT3Sharing(fake.sharing);
  try {
    expect(await createShareCode({ access: "read-only", label: "Desk" })).toEqual({
      code: "ABCD-1234",
      expiresAt: "2030-01-01T00:00:00.000Z",
      mcpUrl: "https://box.taila03488.ts.net/pe/mcp",
    });
    expect(fake.created).toEqual([{ access: "read-only", label: "Desk" }]);
    expect(await createShareCode({ access: "admin" })).toMatchObject({
      refused: true,
      status: 400,
    });
    expect(await revokeShareClient({ id: "c1" })).toEqual({ revoked: true });
    expect(await revokeShareClient({ id: "c1" })).toEqual({ revoked: false });
    expect(await revokeShareClient({})).toMatchObject({ refused: true, status: 400 });
  } finally {
    unbind();
  }
});

test("/pe/share is loopback-only and works through the plugin on the loopback", async () => {
  const fake = fakeSharing({ tailscaleServeEnabled: false, tailscaleUrl: null, clients: [] });
  const harness = createMockPluginServer(() => ({ kind: "absent" }));
  Object.assign(harness.host, { sharing: fake.sharing });
  const rwToken: Extract<T3PluginMcpClientAuthResult, { kind: "authenticated" }> = {
    kind: "authenticated",
    label: "Laptop",
    access: "full-access",
    pairingId: "a".repeat(64),
    peerLink: false,
  };
  harness.host.authenticateMcpClient = async (req) =>
    req.headers.authorization === "Bearer remote-token" ? rwToken : { kind: "absent" };
  const config = {
    ...resolveDesktopHostConfig(["node", "pe-host", "--no-revit"], { buildStamp: null }),
    rootPath: stateDir,
  };
  await registerPePlugin(harness.host, config);
  try {
    const { port, base } = await harness.listen();
    harness.fireListening(port);
    for (const path of ["/pe/share", "/pe/share/code", "/pe/share/revoke"]) {
      const remote = await fetch(`${base}${path}`, {
        method: path === "/pe/share" ? "GET" : "POST",
        headers: { ...REMOTE_HEADERS, authorization: "Bearer remote-token" },
      });
      expect(remote.status).toBe(403);
      expect(remote.headers.get("x-pe-refusal")).toBe("identity.local-only");
      await remote.body?.cancel();
    }
    const local = await fetch(`${base}/pe/share`);
    expect(local.status).toBe(200);
    expect(await local.json()).toMatchObject({ t3: true, enabled: false, clients: [] });
  } finally {
    await harness.closeAll();
  }
});
