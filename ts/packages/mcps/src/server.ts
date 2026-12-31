import { Option, Schema } from "effect";
import { McpServer, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { peaProductTools } from "./pea/index.ts";
import { peaAgentInstructions } from "./pea/instructions.ts";
import { picturesOf } from "./shared/read-image.ts";
import { capResultText, spillOwner } from "./shared/spill.ts";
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

function toContent(tool: McpTool, result: unknown, owner?: string): CallToolResult {
  const shown = picturesOf(result);
  if (shown)
    return {
      content: [
        { type: "text", text: shown.text },
        ...shown.images.map((image) => ({
          type: "image" as const,
          data: image.data,
          mimeType: image.mediaType,
        })),
      ],
    };
  const record = result as { isError?: unknown; text?: unknown; content?: unknown } | null;
  if (record?.isError === true) {
    const message = record.text ?? record.content;
    const text = typeof message === "string" ? message : JSON.stringify(result);
    return {
      isError: true,
      content: [{ type: "text", text: capResultText(tool.id, message ?? result, text, { owner }) }],
    };
  }
  const text = typeof result === "string" ? result : JSON.stringify(result);
  return { content: [{ type: "text", text: capResultText(tool.id, result, text, { owner }) }] };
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
          return toContent(
            tool,
            await tool.execute(input as never, { host }),
            spillOwner(host.caller),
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
