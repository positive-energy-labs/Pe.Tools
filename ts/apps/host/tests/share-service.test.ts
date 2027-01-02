import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { hostContextTokenPath } from "@pe/host-contracts/node/service-identity";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import registerPePlugin from "../src/plugin.ts";
import {
  bindSharing,
  createShareCode,
  revokeShareClient,
  setShareEnabled,
  shareStatus,
  type T3Sharing,
} from "../src/share-service.ts";
import { createTailnetShare, tailnetOwnerOf, type Tailscale } from "../src/tailnet-share.ts";
import { createMockPluginServer } from "./plugin-harness.ts";

const DNS = "revit-pc.example.ts.net";
const OWNER = "owner@example.com";
const OWN_LAPTOP = "100.64.0.2";
const OTHER_PERSON = "100.64.0.3";
const TAGGED = "100.64.0.4";
const SAME_LOGIN = "100.64.0.5";
const OWNER_ID = "9007199254740993";
const OTHER_ID = "9007199254740992";

const withNumberIds = (value: unknown) =>
  JSON.stringify(value).replace(/"(UserID|ID)":"(\d+)"/g, '"$1":$2');

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "pe-share-"));
});
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

type Handlers = Record<string, { Proxy?: string }>;
function fakeTailscale() {
  const state = {
    backend: "Running",
    user: OWNER_ID,
    tags: undefined as string[] | undefined,
    https: true,
    funnel: false,
    down: false,
    handlers: {} as Handlers,
    whois: {
      [OWN_LAPTOP]: { user: OWNER_ID, name: "laptop" },
      [OTHER_PERSON]: { user: OTHER_ID, name: "theirs" },
      [TAGGED]: { user: OWNER_ID, name: "runner", tags: ["tag:ci"] },
      [SAME_LOGIN]: { user: OTHER_ID, name: "elsewhere" },
    } as Record<string, { user: string; name: string; tags?: string[] }>,
  };
  const tailscale: Tailscale = async (args) => {
    const [command, ...rest] = args;
    if (state.down) throw Error("failed to connect to local tailscaled");
    if (command === "status")
      return withNumberIds({
        BackendState: state.backend,
        Self: {
          DNSName: `${DNS}.`,
          UserID: state.user,
          Tags: state.tags,
          CapMap: state.https ? { https: null } : {},
        },
        User: { [OWNER_ID]: { LoginName: OWNER }, [OTHER_ID]: { LoginName: "other@example.com" } },
      });
    if (command === "whois") {
      const found = state.whois[rest.at(-1)!];
      if (!found) throw Error("peer not found");
      return withNumberIds({
        Node: {
          StableID: `n-${found.name}`,
          Name: `${found.name}.example.ts.net.`,
          Tags: found.tags,
        },
        UserProfile: { ID: found.user },
      });
    }
    if (rest[0] === "status")
      return JSON.stringify({
        Web: { [`${DNS}:443`]: { Handlers: state.handlers } },
        AllowFunnel: { [`${DNS}:443`]: state.funnel },
      });
    const mount = rest.find((arg) => arg.startsWith("--set-path="))!.slice("--set-path=".length);
    if (rest.at(-1) === "off") delete state.handlers[mount];
    else state.handlers[mount] = { Proxy: rest.at(-1)! };
    return "";
  };
  return { state, tailscale };
}

const fromServe = (address: string, login: string | undefined = OWNER) => ({
  host: DNS,
  "x-forwarded-host": DNS,
  "x-forwarded-proto": "https",
  "x-forwarded-for": address,
  ...(login ? { "tailscale-user-login": login } : {}),
});

async function doorServer(share: ReturnType<typeof createTailnetShare>) {
  const server = createServer(async (req, res) => {
    const received = share.receive(req);
    if (typeof received !== "string") await received;
    res.end(
      JSON.stringify({
        received: typeof received === "string" ? received : "checked",
        url: req.url,
        owner: tailnetOwnerOf(req)?.label ?? null,
      }),
    );
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const ask = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ received: string; url: string; owner: string | null }>((resolve, reject) => {
      request({ port, host: "127.0.0.1", path, method: "POST", headers }, async (res) => {
        let text = "";
        for await (const chunk of res) text += chunk;
        resolve(JSON.parse(text));
      })
        .once("error", reject)
        .end();
    });
  return { port, ask, close: () => new Promise((done) => server.close(done)) };
}

test("only the owner's own devices arriving through Serve are let in without a code", async () => {
  const { state, tailscale } = fakeTailscale();
  const share = createTailnetShare(stateDir, tailscale);
  const server = await doorServer(share);
  try {
    await share.listening(server.port);
    expect(share.status()).toMatchObject({ enabled: false, live: false, mcpUrl: null });
    expect(state.handlers).toEqual({});

    await share.setEnabled(true);
    expect(share.status()).toMatchObject({
      live: true,
      problem: null,
      mcpUrl: `https://${DNS}/pe/mcp`,
      account: OWNER,
    });
    const door = new URL(state.handlers["/pe/mcp"]!.Proxy!).pathname;
    const wellKnown = new URL(state.handlers["/.well-known"]!.Proxy!).pathname;

    expect(await server.ask(door, fromServe(OWN_LAPTOP))).toEqual({
      received: "checked",
      url: "/pe/mcp",
      owner: "laptop",
    });
    expect(share.status().devices).toMatchObject([{ name: "laptop" }]);

    const denied: Array<[string, Record<string, string>]> = [
      ["another person", fromServe(OTHER_PERSON, "other@example.com")],
      ["another person under the owner's name", fromServe(OTHER_PERSON)],
      ["a tagged device", { ...fromServe(TAGGED, ""), "tailscale-user-login": "" }],
      ["a tagged device under the owner's name", fromServe(TAGGED)],
      ["an unknown address", fromServe("203.0.113.9")],
      ["Funnel", { ...fromServe(OWN_LAPTOP), "tailscale-funnel-request": "?1" }],
      ["a cross-site page", { ...fromServe(OWN_LAPTOP), origin: "https://evil.example" }],
      ["a same-site page", { ...fromServe(OWN_LAPTOP), origin: `https://${DNS}` }],
      ["a no-cors request", { ...fromServe(OWN_LAPTOP), "sec-fetch-site": "cross-site" }],
      ["a rebound name", { ...fromServe(OWN_LAPTOP), "x-forwarded-host": "evil.example" }],
      ["a presented token", { ...fromServe(OWN_LAPTOP), authorization: "Bearer revoked" }],
    ];
    for (const [who, headers] of denied)
      expect((await server.ask(door, headers)).owner, who).toBeNull();

    for (const path of ["/pe/mcp", `/pe/tailnet/${"A".repeat(43)}/pe/mcp`])
      expect(await server.ask(path, fromServe(OWN_LAPTOP)), path).toMatchObject({
        received: "unknown",
        owner: null,
      });

    const metadata = `${wellKnown}/oauth-authorization-server/pe/mcp`;
    expect((await server.ask(metadata, fromServe(OWN_LAPTOP))).received).toBe("no-sign-in");
    expect(await server.ask(metadata, fromServe(OTHER_PERSON, "other@example.com"))).toMatchObject({
      received: "pass",
      url: "/.well-known/oauth-authorization-server/pe/mcp",
    });

    const unsure = { "the same login elsewhere": SAME_LOGIN, "an unknown address": "203.0.113.9" };
    for (const [who, address] of Object.entries(unsure)) {
      expect((await server.ask(door, fromServe(address))).owner, who).toBeNull();
      expect((await server.ask(metadata, fromServe(address))).received, who).toBe("pass");
    }

    await share.setEnabled(false);
    expect(state.handlers).toEqual({});
    expect((await server.ask(door, fromServe(OWN_LAPTOP))).received).toBe("unknown");
  } finally {
    await share.close();
    await server.close();
  }
});

test("sharing survives a restart on another port and never takes a live program's address", async () => {
  const { state, tailscale } = fakeTailscale();
  const other = await doorServer(createTailnetShare(stateDir, tailscale));
  const first = createTailnetShare(stateDir, tailscale);
  await first.listening(50_001);
  await first.setEnabled(true);
  const before = { ...state.handlers };
  const second = createTailnetShare(stateDir, tailscale);
  const third = createTailnetShare(stateDir, tailscale);
  try {
    await second.listening(50_002);
    expect(second.status().live).toBe(true);
    expect(state.handlers["/"]).toEqual({ Proxy: "http://127.0.0.1:50002" });
    expect(state.handlers["/pe/mcp"]).not.toEqual(before["/pe/mcp"]);

    const stopped = { "/": { Proxy: "http://127.0.0.1:1" } };
    state.handlers = { ...stopped };
    await second.setEnabled(true);
    expect(second.status()).toMatchObject({ live: true, codes: false });
    expect(state.handlers).toMatchObject(stopped);

    state.handlers = { "/": { Proxy: `http://127.0.0.1:${other.port}` } };
    await third.listening(50_003);
    expect(third.status()).toMatchObject({ live: true, codes: false });
    const beside = { "/": { Proxy: `http://127.0.0.1:${other.port}` } };
    expect(Object.keys(state.handlers)).toEqual(["/", "/pe/mcp"]);
    expect(state.handlers).toMatchObject(beside);
    await third.setEnabled(false);
    expect(state.handlers).toEqual(beside);

    state.handlers["/pe/mcp"] = { Proxy: `http://127.0.0.1:${other.port}/pe/tailnet/x/pe/mcp` };
    await third.setEnabled(true);
    expect(third.status()).toMatchObject({ live: false, mcpUrl: null });
    expect(third.status().problem).toContain("Another Pe.Tools");
  } finally {
    await Promise.all([first.close(), second.close(), third.close(), other.close()]);
  }
});

test("nothing this product mounted outlives its use, however the Host stopped", async () => {
  const { state, tailscale } = fakeTailscale();
  const taken = await doorServer(createTailnetShare(stateDir, tailscale));
  const shares: Array<ReturnType<typeof createTailnetShare>> = [];
  const start = async (port: number) => {
    const share = createTailnetShare(stateDir, tailscale);
    shares.push(share);
    await share.listening(port);
    return share;
  };
  try {
    const first = await start(taken.port);
    await first.setEnabled(true);
    expect(Object.keys(state.handlers)).toHaveLength(3);
    const crashed = { ...state.handlers };
    await first.close();
    expect(state.handlers).toEqual({});

    await (await start(taken.port)).setEnabled(true);
    const moved = await start(50_010);
    expect(moved.status()).toMatchObject({ live: true, codes: true });
    expect(state.handlers["/"]).toEqual({ Proxy: "http://127.0.0.1:50010" });
    expect(state.handlers["/pe/mcp"]).not.toEqual(crashed["/pe/mcp"]);

    state.funnel = true;
    expect((await start(50_010)).status().problem).toContain("Funnel");
    expect(state.handlers).toEqual({});
    state.funnel = false;

    const offline = await start(50_010);
    expect(offline.status().live).toBe(true);
    state.down = true;
    await offline.setEnabled(false);
    expect(offline.status()).toMatchObject({ enabled: false, live: false });
    expect(offline.status().problem).toBeTruthy();
    expect(Object.keys(state.handlers)).toHaveLength(3);
    state.down = false;
    expect((await start(50_011)).status()).toMatchObject({ enabled: false, problem: null });
    expect(state.handlers).toEqual({});

    const conflicted = await start(50_012);
    await conflicted.setEnabled(true);
    const rival = { Proxy: `http://127.0.0.1:${taken.port}/pe/tailnet/x/pe/mcp` };
    state.handlers["/pe/mcp"] = rival;
    await conflicted.setEnabled(true);
    expect(conflicted.status()).toMatchObject({ live: false, mcpUrl: null });
    expect(state.handlers["/pe/mcp"]).toEqual(rival);
    expect(state.handlers["/.well-known"]).toBeUndefined();
  } finally {
    state.down = false;
    for (const share of shares) await share.close();
    await taken.close();
  }
});

test("a machine that cannot share says why, and Funnel withdraws the address", async () => {
  const { state, tailscale } = fakeTailscale();
  const share = createTailnetShare(stateDir, tailscale);
  try {
    await share.listening(50_004);
    state.backend = "NeedsLogin";
    await share.setEnabled(true);
    expect(share.status().problem).toContain("sign in");
    state.backend = "Running";
    state.https = false;
    await share.setEnabled(true);
    expect(share.status().problem).toContain("login.tailscale.com/admin/dns");
    state.https = true;
    await share.setEnabled(true);
    expect(share.status()).toMatchObject({ live: true, problem: null });
    state.funnel = true;
    await share.setEnabled(true);
    expect(share.status()).toMatchObject({ live: false, mcpUrl: null });
    expect(share.status().problem).toContain("Funnel");
    expect(state.handlers).toEqual({});
    state.funnel = false;
    state.tags = ["tag:server"];
    await share.setEnabled(true);
    expect(share.status()).toMatchObject({ live: true, account: null });
  } finally {
    await share.close();
  }
});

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

function fakeSharing() {
  let clients: Array<typeof client> = [client];
  const created: unknown[] = [];
  const sharing: T3Sharing = {
    status: async () => ({ clients }),
    createCode: async (input) => {
      created.push(input);
      return { code: "ABCD-1234", expiresAt: "2030-01-01T00:00:00.000Z" };
    },
    revoke: async (id) => {
      const before = clients.length;
      clients = clients.filter((entry) => entry.id !== id);
      return clients.length < before;
    },
  };
  return { sharing, created };
}

test("codes stay as the second way in, through T3", async () => {
  const { tailscale } = fakeTailscale();
  const share = createTailnetShare(stateDir, tailscale);
  const fake = fakeSharing();
  let unbind = bindSharing(share, undefined);
  try {
    await share.listening(50_005);
    expect(await shareStatus()).toMatchObject({ codes: false, clients: [] });
    expect(await createShareCode({ access: "full-access" })).toMatchObject({ status: 503 });
    unbind();
    unbind = bindSharing(share, fake.sharing);
    expect(await setShareEnabled({})).toMatchObject({ refused: true, status: 400 });
    expect(await setShareEnabled({ enabled: true })).toMatchObject({
      live: true,
      codes: true,
      clients: [client],
    });
    expect(existsSync(join(stateDir, "tailscale-serve.enabled"))).toBe(true);
    expect(await createShareCode({ access: "read-only", label: "Desk" })).toEqual({
      code: "ABCD-1234",
      expiresAt: "2030-01-01T00:00:00.000Z",
      mcpUrl: `https://${DNS}/pe/mcp`,
    });
    expect(fake.created).toEqual([{ access: "read-only", label: "Desk" }]);
    expect(await createShareCode({ access: "admin" })).toMatchObject({ status: 400 });
    expect(await revokeShareClient({ id: "c1" })).toEqual({ revoked: true });
    expect(await revokeShareClient({ id: "c1" })).toEqual({ revoked: false });
  } finally {
    unbind();
    await share.close();
  }
});

test("through the plugin an owner's device opens MCP, and only the loopback administers sharing", async () => {
  const { state, tailscale } = fakeTailscale();
  const config = {
    ...resolveDesktopHostConfig(["node", "pe-host", "--no-revit"], { buildStamp: null }),
    rootPath: stateDir,
  };
  const harness = createMockPluginServer((req) =>
    req.headers.cookie === "session=remote-owner"
      ? { kind: "authenticated", role: "owner" }
      : { kind: "absent" },
  );
  Object.assign(harness.host, { sharing: fakeSharing().sharing });
  await registerPePlugin(harness.host, config, tailscale);
  try {
    const { port, base } = await harness.listen();
    harness.fireListening(port);
    const tokenPath = hostContextTokenPath(stateDir, config.serviceName);
    await expect.poll(() => existsSync(tokenPath)).toBe(true);
    const on = await fetch(`${base}/pe/share`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: readFileSync(tokenPath, "utf8").trim(),
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ live: true, account: OWNER });
    const door = state.handlers["/pe/mcp"]!.Proxy!;
    const open = (headers: Record<string, string>) =>
      fetch(door, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "laptop-agent", version: "1" },
          },
        }),
      });
    const { host: _, ...own } = fromServe(OWN_LAPTOP);
    const { host: __, ...theirs } = fromServe(OTHER_PERSON, "other@example.com");
    const opened = await open(own);
    expect(opened.status).toBe(200);
    expect(opened.headers.get("mcp-session-id")).toBeTruthy();
    const refused = await open(theirs);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain(`https://${DNS}/.well-known/`);
    const page = await open({ ...own, origin: "https://evil.example" });
    expect(page.status).toBeGreaterThanOrEqual(401);

    for (const path of ["/pe/share", "/pe/share/code", "/pe/share/revoke"]) {
      const remote = await fetch(`${base}${path}`, {
        method: path === "/pe/share" ? "GET" : "POST",
        headers: own,
      });
      expect(remote.status, path).toBe(401);
    }

    const before = { ...state.handlers };
    for (const path of [
      "/pe/share",
      "/pe/share/",
      "/pe/SHARE",
      "//pe/share",
      "/pe//share",
      "/pe/%73hare",
      "/pe/share;x=1",
      "/x/../pe/share",
    ])
      for (const method of ["GET", "PUT"]) {
        const status = await new Promise<number>((resolve, reject) => {
          const headers = {
            ...own,
            cookie: "session=remote-owner",
            "content-type": "application/json",
          };
          request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
            res.resume();
            resolve(res.statusCode!);
          })
            .once("error", reject)
            .end(method === "PUT" ? JSON.stringify({ enabled: false }) : undefined);
        });
        expect([403, 404], `${method} ${path} answered ${status}`).toContain(status);
      }
    expect(state.handlers).toEqual(before);
  } finally {
    await harness.closeAll();
  }
});
