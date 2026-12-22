import { randomUUID } from "node:crypto";
import { Option, Schema } from "effect";
import { McpServer, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { peaProductTools } from "./pea/index.ts";
import { peaAgentInstructions } from "./pea/instructions.ts";
import { capResultText } from "./shared/spill.ts";
import type { McpTool, PeaToolHost } from "./shared/tool.ts";

const engineCall = Schema.Union([
  Schema.Struct({ "claudecode/toolUseId": Schema.NonEmptyString }),
  Schema.Struct({ callId: Schema.NonEmptyString }),
]);
const engineCallId = (meta: unknown) =>
  Option.match(Schema.decodeUnknownOption(engineCall)(meta), {
    onNone: () => undefined,
    onSome: (call) => ("callId" in call ? call.callId : call["claudecode/toolUseId"]),
  });

function toContent(tool: McpTool, result: unknown): CallToolResult {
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

export interface PeaToolCall {
  readonly tool: string;
  readonly requestId: string | number;
  readonly engineCallId: string | undefined;
  readonly signal: AbortSignal;
}

export interface PeaMcpSession {
  readonly t3: boolean;
  readonly open: (
    call: PeaToolCall,
  ) =>
    | { readonly host: PeaToolHost; readonly release?: () => void }
    | Promise<{ readonly host: PeaToolHost; readonly release?: () => void }>;
}

export async function createPeaMcpServer(session: PeaMcpSession): Promise<McpServer> {
  const server = new McpServer(
    { name: "pea", version: "0.0.0" },
    session.t3 ? {} : { instructions: peaAgentInstructions },
  );
  const calls = new Map<string, string>();
  for (const tool of Object.values(peaProductTools))
    server.registerTool(
      tool.id,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (input: unknown, ctx: ServerContext): Promise<CallToolResult> => {
        const { id: requestId, signal, _meta } = ctx.mcpReq;
        let release: (() => void) | undefined;
        try {
          signal.throwIfAborted();
          const opened = await session.open({
            tool: tool.id,
            requestId,
            engineCallId: engineCallId(_meta),
            signal,
          });
          release = opened.release;
          const { host } = opened;
          signal.throwIfAborted();
          const key = JSON.stringify([
            host.caller && "context" in host.caller ? host.caller.context : null,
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
              mcp: { extra: { requestId } },
              host,
            }),
          );
        } catch (error) {
          return {
            isError: true,
            content: [
              { type: "text", text: error instanceof Error ? error.message : String(error) },
            ],
          };
        } finally {
          release?.();
        }
      },
    );
  return server;
}

export {
  SUPPORTED_PROTOCOL_VERSIONS,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
export type { PeaToolHost } from "./shared/tool.ts";
export { inProcessToolHost } from "./shared/tool.ts";
