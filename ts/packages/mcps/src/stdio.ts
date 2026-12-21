import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { HOST_CONTEXT_VARIABLE, PE_MCP_PATH } from "@pe/host-contracts/contracts";
import { credentialRegistry } from "@pe/host-contracts/credential-read";
import { resolveHostBaseUrl } from "@pe/product-catalog/node/host-config";
import { PE_AGENT_SHELL_VARIABLE, contextFetch } from "@pe/runtime/context";
import { createPeaMcpServer } from "./server.ts";
import { processToolHost } from "./shared/tool.ts";

export async function startPeaMcp(hostBaseUrl?: string) {
  if (process.env[PE_AGENT_SHELL_VARIABLE] !== undefined)
    throw Error("A T3 shell cannot start pea mcp. Use Pea's MCP tools.");
  const context = credentialRegistry.read(
    "caller:terminal",
    () => process.env[HOST_CONTEXT_VARIABLE]?.trim() || undefined,
  );
  if (!context) return startExternalMcp(hostBaseUrl);
  const base = hostBaseUrl ?? resolveHostBaseUrl();
  const server = await createPeaMcpServer({
    t3: false,
    open: ({ signal }) => ({ host: processToolHost(base, signal) }),
  });
  await server.connect(new StdioServerTransport());
  return server;
}

async function startExternalMcp(hostBaseUrl?: string) {
  const client = new Client({ name: "pea-stdio", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(PE_MCP_PATH, hostBaseUrl ?? resolveHostBaseUrl()),
    { fetch: contextFetch },
  );
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close();
    throw error;
  }
  const server = new Server(
    { name: "pea", version: "0.0.0" },
    { capabilities: { tools: {} }, instructions: client.getInstructions() },
  );
  const close = async () => {
    try {
      await transport.terminateSession();
    } finally {
      await client.close();
      await server.close();
    }
  };
  process.stdin.once("end", () => {
    void close();
  });
  const stdio = new StdioServerTransport();
  await server.connect(stdio);
  const initialize = stdio.onmessage!;
  transport.onmessage = (message) => {
    void stdio.send(message);
  };
  stdio.onmessage = (message) => {
    if (
      "method" in message &&
      ["initialize", "notifications/initialized"].includes(message.method)
    ) {
      initialize(message);
      return;
    }
    void transport.send(message).catch((error) => {
      if ("method" in message && "id" in message)
        void stdio.send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        });
    });
  };
  return { close };
}
