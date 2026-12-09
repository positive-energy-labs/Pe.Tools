import { randomUUID } from "node:crypto";
import { withInvocationContext, type InvocationContext } from "@pe/runtime/context";
import { HOST_CONTEXT_HEADER, HOST_ENGINE_CALL_HEADER } from "@pe/host-contracts/contracts";
import { Option, Schema } from "effect";
/** Pea's tool registration shared by stdio and HTTP transports. */
import { McpServer, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { peaProductTools } from "./pea/index.ts";
import { peaAgentInstructions } from "./pea/instructions.ts";
import { capResultText } from "./shared/spill.ts";
import type { McpTool } from "./shared/tool.ts";

/** The engine's own name for one tool call: Claude's tool-use id, or Codex's call id (0.162+). */
const engineCall = Schema.Union([
  Schema.Struct({ "claudecode/toolUseId": Schema.NonEmptyString }),
  Schema.Struct({ callId: Schema.NonEmptyString }),
]);
const engineCallId = (meta: unknown) =>
  Option.match(Schema.decodeUnknownOption(engineCall)(meta), {
    onNone: () => undefined,
    onSome: (call) => ("callId" in call ? call.callId : call["claudecode/toolUseId"]),
  });

/** A tool result as MCP content: model output parts when the tool shapes them, else JSON text. */
export function toContent(tool: McpTool, result: unknown): CallToolResult {
  const modelOutput = tool.toModelOutput?.(result) as
    | {
        type: "content";
        value: Array<{ type: string; text?: string; data?: string; mediaType?: string }>;
      }
    | undefined;
  if (modelOutput?.type === "content")
    return {
      content: modelOutput.value.map((part) =>
        part.type === "media"
          ? { type: "image", data: part.data ?? "", mimeType: part.mediaType ?? "image/png" }
          : { type: "text", text: part.text ?? "" },
      ),
    };
  const record = result as { isError?: unknown; text?: unknown; content?: unknown } | null;
  if (record?.isError === true) {
    const message = record.text ?? record.content;
    const text = typeof message === "string" ? message : JSON.stringify(result);
    return {
      isError: true,
      content: [{ type: "text", text: capResultText(tool.id, message ?? result, text) }],
    };
  }
  const text = typeof result === "string" ? result : JSON.stringify(result);
  return { content: [{ type: "text", text: capResultText(tool.id, result, text) }] };
}

/**
 * Pea's tools over one MCP session. `context` is the session's live context: a T3 thread's caller
 * names the turn live when each call arrives, so every call reads it then (`mcp-route.ts`).
 */
export async function createPeaMcpServer(context: InvocationContext): Promise<McpServer> {
  // A T3 session gets the kernel in its provider's system prompt (t3-provider-homes.ts); a second
  // copy here doubled it in Claude's context. External clients still read it from MCP.
  const t3 = context.caller?.kind === "pea";
  const server = new McpServer(
    { name: "pea", version: "0.0.0" },
    t3 ? {} : { instructions: peaAgentInstructions },
  );
  const calls = new Map<string, string>();
  for (const tool of Object.values(peaProductTools))
    server.registerTool(
      tool.id,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (input: unknown, ctx: ServerContext): Promise<CallToolResult> => {
        const { id: requestId, signal, _meta } = ctx.mcpReq;
        try {
          signal.throwIfAborted();
          const live = { ...context };
          // T3's bearer proves the run; the engine's call id only names a call inside it.
          const call =
            live.caller?.kind === "pea" && live.caller.run ? engineCallId(_meta) : undefined;
          const headers: Readonly<Record<string, string>> = Object.freeze({
            ...live.headers,
            ...(call ? { [HOST_ENGINE_CALL_HEADER]: call } : {}),
          });
          const caller =
            call && live.caller?.kind === "pea" && live.caller.run
              ? Object.freeze({
                  ...live.caller,
                  run: Object.freeze({ ...live.caller.run, engineCallId: call }),
                })
              : live.caller;
          const bound = { ...live, caller, headers, signal };
          return await withInvocationContext(bound, async () => {
            await bound.beforeTool?.(tool.id);
            signal.throwIfAborted();
            const key = JSON.stringify([
              headers[HOST_CONTEXT_HEADER] ??
                (live.caller?.kind === "pea" ? live.caller.context : undefined),
              requestId,
            ]);
            let id = calls.get(key);
            if (!id) {
              id = randomUUID();
              calls.set(key, id);
            }
            return toContent(
              tool,
              await tool.execute(input as never, {
                agent: { toolCallId: id },
                // v2 moved the request id to ctx.mcpReq.id; tools still read the v1-shaped extra.requestId.
                mcp: { extra: { requestId } },
              }),
            );
          });
        } catch (error) {
          return {
            isError: true,
            content: [
              { type: "text", text: error instanceof Error ? error.message : String(error) },
            ],
          };
        }
      },
    );
  return server;
}

export {
  SUPPORTED_PROTOCOL_VERSIONS,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
