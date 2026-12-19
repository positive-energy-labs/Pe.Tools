import { Client, StreamableHTTPClientTransport, type Tool } from "@modelcontextprotocol/client";
import { apertureGatewaySchema } from "@pe/host-contracts/aperture";

export type ApertureMcp = {
  tools: readonly Tool[];
  call: (tool: Tool, args: Record<string, unknown>) => Promise<{ text: string; error: boolean }>;
};

/** One operation, one gateway, one fresh listing. No provider context or auth handoff. The caller
 * owns the session and must `close` it; `withApertureMcp` does both for a plain async callback. */
export async function openApertureMcp(
  gateway: string,
): Promise<{ mcp: ApertureMcp; close: () => Promise<void> }> {
  const url = new URL("/v1/mcp", apertureGatewaySchema.parse(gateway));
  const client = new Client({ name: "pe-host", version: "0.0.0" });
  const signal = AbortSignal.timeout(15_000);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { credentials: "omit", redirect: "error" },
    // Include the SDK's session startup and teardown in the same deadline.
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      }),
  });
  const close = async () => {
    // A teardown failure cannot change the result of an acknowledged write.
    await transport.terminateSession().catch(() => undefined);
    await client.close();
  };
  try {
    await client.connect(transport, { signal });
    // Calling without a cursor makes this SDK aggregate all pages.
    const { tools } = await client.listTools(undefined, { signal });
    const mcp: ApertureMcp = {
      tools,
      async call(tool, args) {
        // Pin the discovered definition. Without it callTool can refresh and retry a header mismatch.
        const result = await client.callTool(
          { name: tool.name, arguments: args },
          { signal, toolDefinition: tool },
        );
        const [part] = result.content;
        if (result.content.length !== 1 || part?.type !== "text")
          throw new Error("Expected one MCP text response.");
        return { text: part.text, error: result.isError === true };
      },
    };
    return { mcp, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function withApertureMcp<T>(
  gateway: string,
  run: (mcp: ApertureMcp) => Promise<T>,
): Promise<T> {
  const { mcp, close } = await openApertureMcp(gateway);
  try {
    return await run(mcp);
  } finally {
    await close();
  }
}
