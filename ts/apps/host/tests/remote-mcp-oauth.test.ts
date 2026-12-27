import { peaAgentInstructions } from "@pe/mcps";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import type { T3PluginMcpClientAuthResult } from "../src/local/plugin-types.ts";
import registerPePlugin from "../src/plugin.ts";
import { createMockPluginServer } from "./plugin-harness.ts";

const MCP_PROTOCOL_VERSION = "2025-11-25";
const REMOTE_HOST = "demo-pur10-11.taila03488.ts.net";
const REMOTE_ORIGIN = `https://${REMOTE_HOST}`;
const REMOTE_HEADERS = {
  host: REMOTE_HOST,
  "x-forwarded-host": REMOTE_HOST,
  "x-forwarded-proto": "https",
  "x-forwarded-for": "100.89.159.35",
};
const MCP_HEADERS = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};

const initBody = (name: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name, version: "1.0.0" },
    },
  });

const parseMcpJson = async (response: Response): Promise<Record<string, unknown>> => {
  const text = await response.text();
  const dataLine = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice("data:".length).trim() : text) as Record<
    string,
    unknown
  >;
};

test("remote Mode 2 /pe/mcp OAuth discovery, connect-agent redirect, R/W vs read-only pairing, and revocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-remote-mcp-"));
  const tokens = new Map<string, Extract<T3PluginMcpClientAuthResult, { kind: "authenticated" }>>();
  const rwPairing = "a".repeat(64);
  const roPairing = "b".repeat(64);
  tokens.set("oauth-rw-token", {
    kind: "authenticated",
    label: "Laptop Claude",
    access: "full-access",
    pairingId: rwPairing,
    peerLink: false,
  });
  tokens.set("oauth-ro-token", {
    kind: "authenticated",
    label: "Readonly Reviewer",
    access: "read-only",
    pairingId: roPairing,
    peerLink: false,
  });

  const harness = createMockPluginServer(() => ({ kind: "absent" }));
  harness.mcpSessions.set("local-thread-bearer", {
    thread: "T-local",
    turn: "R-1",
    stopRequested: false,
    ancestors: [],
    initiatingRole: "owner",
  });
  harness.host.authenticateMcpClient = async (req) => {
    const match = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i);
    if (!match) return { kind: "absent" };
    return tokens.get(match[1]!) ?? { kind: "rejected" };
  };

  const config = {
    ...resolveDesktopHostConfig(["node", "pe-host", "--no-revit"], { buildStamp: null }),
    rootPath: root,
  };
  await registerPePlugin(harness.host, config);
  try {
    const { port, base } = await harness.listen();
    harness.fireListening(port);

    const metadata = await fetch(`${base}/.well-known/oauth-protected-resource/pe/mcp`, {
      headers: REMOTE_HEADERS,
    });
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toEqual({
      resource: `${REMOTE_ORIGIN}/pe/mcp`,
      authorization_servers: [REMOTE_ORIGIN],
      scopes_supported: ["orchestration:read", "orchestration:operate"],
      bearer_methods_supported: ["header"],
      resource_name: "Pe.Tools",
    });

    const approvalRedirect = await fetch(`${base}/connect-agent?client_id=c1&state=s1`, {
      headers: REMOTE_HEADERS,
      redirect: "manual",
    });
    expect(approvalRedirect.status).toBe(302);
    expect(approvalRedirect.headers.get("location")).toBe(
      "/_t3/connect-agent?client_id=c1&state=s1",
    );

    const unauth = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, ...REMOTE_HEADERS },
      body: initBody("Unpaired Laptop"),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${REMOTE_ORIGIN}/.well-known/oauth-protected-resource/pe/mcp"`,
    );

    const leakedThread = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        ...REMOTE_HEADERS,
        authorization: "Bearer local-thread-bearer",
      },
      body: initBody("Leaked Thread"),
    });
    expect(leakedThread.status).toBe(403);
    expect(leakedThread.headers.get("x-pe-refusal")).toBe("identity.local-only");

    const nonMcpRoute = await fetch(`${base}/fans`, {
      headers: { ...REMOTE_HEADERS, authorization: "Bearer oauth-rw-token" },
    });
    expect(nonMcpRoute.status).toBe(403);
    expect(nonMcpRoute.headers.get("x-pe-refusal")).toBe("identity.local-only");

    const rwInit = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, ...REMOTE_HEADERS, authorization: "Bearer oauth-rw-token" },
      body: initBody("Laptop Claude"),
    });
    expect(rwInit.status).toBe(200);
    const rwSessionId = rwInit.headers.get("mcp-session-id");
    expect(rwSessionId).toBeTruthy();
    const rwPayload = await parseMcpJson(rwInit);
    expect((rwPayload.result as { instructions?: string })?.instructions).toBe(
      peaAgentInstructions,
    );

    const rwSessionHeaders = {
      ...MCP_HEADERS,
      ...REMOTE_HEADERS,
      authorization: "Bearer oauth-rw-token",
      "mcp-session-id": rwSessionId!,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };
    const rwRead = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: rwSessionHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "pe_read", arguments: { key: "op:host.status" } },
      }),
    });
    expect(rwRead.status).toBe(200);
    const rwReadBody = await parseMcpJson(rwRead);
    expect(
      (rwReadBody.result as { isError?: boolean })?.isError,
      JSON.stringify(rwReadBody),
    ).not.toBe(true);

    const rwFeedback = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: rwSessionHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "pe_do",
          arguments: {
            key: "op:agent.feedback",
            input: {
              kind: "note",
              summary: "remote mode 2 write proof",
              detail: "paired external mcp client writes without extra holds",
            },
          },
        },
      }),
    });
    expect(rwFeedback.status).toBe(200);
    const rwFeedbackText = JSON.stringify(await parseMcpJson(rwFeedback));
    expect(rwFeedbackText).not.toContain("auth.read-only");
    expect(rwFeedbackText).not.toContain("device.unpaired");

    const roInit = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, ...REMOTE_HEADERS, authorization: "Bearer oauth-ro-token" },
      body: initBody("Readonly Reviewer"),
    });
    expect(roInit.status).toBe(200);
    const roSessionId = roInit.headers.get("mcp-session-id")!;
    const roWrite = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        ...REMOTE_HEADERS,
        authorization: "Bearer oauth-ro-token",
        "mcp-session-id": roSessionId,
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "pe_do",
          arguments: {
            key: "op:agent.feedback",
            input: {
              kind: "note",
              summary: "should be refused",
              detail: "explicit read-only pairing stays read-only",
            },
          },
        },
      }),
    });
    expect(roWrite.status).toBe(200);
    expect(JSON.stringify(await parseMcpJson(roWrite))).toMatch(/read-only|auth\.read-only/i);

    tokens.delete("oauth-rw-token");
    const revoked = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: rwSessionHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/list",
      }),
    });
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${REMOTE_ORIGIN}/.well-known/oauth-protected-resource/pe/mcp"`,
    );

    const localInit = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: initBody("Local Claude Code"),
    });
    expect(localInit.status).toBe(200);
    const localSessionId = localInit.headers.get("mcp-session-id")!;
    const localWrite = await fetch(`${base}/pe/mcp`, {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        "mcp-session-id": localSessionId,
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "pe_do",
          arguments: {
            key: "op:agent.feedback",
            input: {
              kind: "note",
              summary: "unpaired localhost write proof",
              detail: "localhost external mcp writes without pairing",
            },
          },
        },
      }),
    });
    expect(localWrite.status).toBe(200);
    const localWriteText = JSON.stringify(await parseMcpJson(localWrite));
    expect(localWriteText).not.toContain("auth.read-only");
    expect(localWriteText).not.toContain("device.unpaired");
  } finally {
    await harness.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
