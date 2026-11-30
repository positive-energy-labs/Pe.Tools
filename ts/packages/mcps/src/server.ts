import { randomUUID } from "node:crypto";
import { withInvocationContext, type InvocationContext } from "@pe/runtime/context";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { Effect, Schema } from "effect";
/** Pea's tool registration shared by stdio and HTTP transports. */
import { McpServer, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { peaProductTools } from "./pea/index.ts";
import { peaAgentInstructions } from "./pea/instructions.ts";
import { capResultText } from "./shared/spill.ts";
import type { McpTool } from "./shared/tool.ts";

const id = Schema.NonEmptyString;
const toolName = Schema.optionalKey(id.check(Schema.isMaxLength(100)));
export const T3ContextRequest = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("claude-startup"), thread: id }),
  Schema.Struct({ kind: Schema.Literal("claude"), thread: id, toolUse: id, toolName }),
  Schema.Struct({ kind: Schema.Literal("codex"), thread: id, turn: id, toolName }),
  Schema.Struct({ kind: Schema.Literal("shell"), thread: id }),
]);
export type T3ContextRequest = typeof T3ContextRequest.Type;

type CallBinding = (
  meta: unknown,
  toolName: string,
) => Effect.Effect<Record<string, string>, Error>;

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

export async function createPeaMcpServer(
  context: InvocationContext,
  bindCall?: CallBinding,
): Promise<McpServer> {
  const bound = { ...context, headers: Object.freeze({ ...context.headers }) };
  // A T3 session gets the kernel in its provider's system prompt (t3-provider-homes.ts); a second
  // copy here doubled it in Claude's context. External clients still read it from MCP.
  const server = new McpServer(
    { name: "pea", version: "0.0.0" },
    bindCall ? {} : { instructions: peaAgentInstructions },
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
          // The SDK owns the request and cancellation outside Effect.
          const binding = bindCall
            ? // effect-edge: als-crossing
              await Effect.runPromise(bindCall(_meta, tool.id), { signal })
            : undefined;
          const headers = { ...bound.headers, ...binding };
          return await withInvocationContext({ ...bound, headers, signal }, async () => {
            await bound.beforeTool?.(tool.id);
            signal.throwIfAborted();
            const key = JSON.stringify([headers[HOST_CONTEXT_HEADER], requestId]);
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

export { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
