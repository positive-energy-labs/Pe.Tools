import { randomUUID } from "node:crypto";
import { Option, Schema } from "effect";
/** Pea's tool registration shared by stdio and HTTP transports. */
import { McpServer, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { peaProductTools } from "./pea/index.ts";
import { peaAgentInstructions } from "./pea/instructions.ts";
import { capResultText, RESULT_CAP_CHARS } from "./shared/spill.ts";
import type { McpTool, PeaToolHost } from "./shared/tool.ts";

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

const activityError = (
  text = "Activity read refused. Use pe_read on the local desktop or terminal.",
): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

/** Bound the complete MCP content after JSON escaping. Never send diagnostics, a file,
 * an excerpt or a fallback body on a private failure. */
function activityContent(result: unknown): CallToolResult {
  const answer = result as
    | { ok?: unknown; result?: { error?: { details?: { problem?: unknown } } } }
    | undefined;
  if (answer?.ok !== true) {
    switch (answer?.result?.error?.details?.problem) {
      case "activity.changed":
        return activityError("activity.changed: Restart the activity read without after.");
      case "activity.size":
        return activityError("activity.size: One observation exceeds the page limit.");
      case "activity.unavailable":
        return activityError("activity.unavailable: Local activity could not be read.");
      case "activity.local-only":
        return activityError("activity.local-only: Activity requires a local desktop or terminal.");
      case "read.input":
        return activityError("Invalid activity window or cursor.");
      default:
        return activityError();
    }
  }
  const content: CallToolResult = { content: [{ type: "text", text: JSON.stringify(result) }] };
  return Buffer.byteLength(JSON.stringify(content)) <= RESULT_CAP_CHARS
    ? content
    : activityError("activity.size: The activity response is too large. Request a smaller window.");
}

/** A spillable tool result as MCP content: model output parts when the tool shapes them, else JSON text. */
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

/** One tool call as the session sees it before it runs. */
export interface PeaToolCall {
  readonly tool: string;
  /** The JSON-RPC id of the `tools/call` request: what a transport correlates its own request by. */
  readonly requestId: string | number;
  /** The engine's own id for this call (Claude's tool-use id, Codex's call id), when it sent one. */
  readonly engineCallId: string | undefined;
  readonly signal: AbortSignal;
}

/**
 * What a transport gives Pea's MCP server (P-009: no ambient context). `open` names the host one
 * call speaks to, as of when the call arrives: a T3 thread's turn is read live per call
 * (`apps/host/src/mcp-route.ts`). `release` runs when the call settles.
 */
export interface PeaMcpSession {
  /** A T3 session gets the kernel in its provider's system prompt, so MCP repeats none. */
  readonly t3: boolean;
  readonly open: (
    call: PeaToolCall,
  ) =>
    | { readonly host: PeaToolHost; readonly release?: () => void }
    | Promise<{ readonly host: PeaToolHost; readonly release?: () => void }>;
}

/** Pea's tools over one MCP session. */
export async function createPeaMcpServer(session: PeaMcpSession): Promise<McpServer> {
  // The plugin registers the kernel with P3. Repeating it here doubles Claude's context cost
  // for these instructions. External clients still read it from MCP.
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
        let invocation: ReturnType<McpTool["prepare"]> | undefined;
        let release: (() => void) | undefined;
        try {
          invocation = tool.prepare(input as never);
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
          // One id per (caller context, MCP request): a T3 turn's context names its turn.
          const key = JSON.stringify([
            host.caller && "context" in host.caller ? host.caller.context : null,
            requestId,
          ]);
          let id = calls.get(key);
          if (!id) {
            id = randomUUID();
            calls.set(key, id);
          }
          const result = await invocation.run({
            agent: { toolCallId: id },
            // v2 moved the request id to ctx.mcpReq.id; tools still read the v1-shaped extra.requestId.
            mcp: { extra: { requestId } },
            host,
          });
          return invocation.mcpOutput ? activityContent(result) : toContent(tool, result);
        } catch (error) {
          if (!invocation)
            return {
              isError: true,
              content: [{ type: "text", text: "Cannot prepare tool call." }],
            };
          if (invocation.mcpOutput) return activityError();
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
