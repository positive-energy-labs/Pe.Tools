import { readCredential, reveal, type Secret } from "@pe/host-contracts/credential-read";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createPeaMcpServer, type T3ContextRequest } from "./server.ts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  HOST_ENGINE_CALL_HEADER,
} from "@pe/host-contracts/contracts";
import { resolveHostBaseUrl } from "./shared/host-config.ts";
import { PE_AGENT_SHELL_VARIABLE, T3_PROVIDER_VARIABLE, contextFetch } from "@pe/runtime/context";
import { Effect, Schema } from "effect";
import {
  exchangeT3Context,
  T3ExchangeError,
  T3_THREAD_VARIABLE,
  t3ExchangeCredential,
} from "./t3-context.ts";

/** T3 stdio exchanges per-call evidence. External stdio initializes at the host's MCP door. */
export async function startPeaMcp(hostBaseUrl?: string) {
  const context = readCredential(
    "caller:terminal",
    () => process.env[HOST_CONTEXT_VARIABLE]?.trim() || undefined,
  );
  const agentShell = process.env[PE_AGENT_SHELL_VARIABLE] !== undefined;
  const provider = agentShell ? process.env[T3_PROVIDER_VARIABLE] : undefined;
  if (agentShell && !provider)
    throw new T3ExchangeError({ message: "A T3 shell cannot start pea mcp. Use Pea's MCP tools." });
  if (!provider && !context) return startExternalMcp(hostBaseUrl);
  const base = hostBaseUrl ?? resolveHostBaseUrl();
  const server = await createPeaMcpServer(
    {
      hostBaseUrl: base,
      headers: context && !provider ? { [HOST_CONTEXT_HEADER]: reveal(context) } : {},
      admissions: new Map(),
      running: new Map(),
    },
    // effect-edge: cli-main
    provider ? await Effect.runPromise(t3CallBinding(base, provider)) : undefined,
  );
  await server.connect(new StdioServerTransport());
  return server;
}

const codexMeta = Schema.Struct({
  "x-codex-turn-metadata": Schema.Struct({
    thread_id: Schema.NonEmptyString,
    turn_id: Schema.NonEmptyString,
  }),
  // Codex 0.162 and later name the call (`codex-rs/core/src/mcp_tool_call.rs`); earlier ones do not.
  callId: Schema.optional(Schema.NonEmptyString),
});
const claudeMeta = Schema.Struct({ "claudecode/toolUseId": Schema.NonEmptyString });
const t3CallBinding = Effect.fn("PeaMcp.t3CallBinding")(function* (base: string, provider: string) {
  const secret = t3ExchangeCredential();
  if (!secret)
    return yield* new T3ExchangeError({ message: "T3 context exchange has no credential." });
  const exchange = (evidence: T3ContextRequest, credential: Secret) =>
    Effect.tryPromise({
      try: (signal) => exchangeT3Context(base, evidence, credential, signal),
      catch: (cause) =>
        cause instanceof T3ExchangeError
          ? cause
          : new T3ExchangeError({ message: "T3 context exchange failed.", cause }),
    });

  if (provider === "claude") {
    const thread = process.env[T3_THREAD_VARIABLE]?.trim();
    if (!thread)
      return yield* new T3ExchangeError({
        message: "Claude MCP launch has no T3 thread identity.",
      });
    const credential = yield* exchange({ kind: "claude-startup", thread }, secret);
    return Effect.fn("PeaMcp.bindClaudeCall")(function* (meta: unknown, toolName: string) {
      const { "claudecode/toolUseId": toolUse } =
        yield* Schema.decodeUnknownEffect(claudeMeta)(meta);
      const token = yield* exchange({ kind: "claude", thread, toolUse, toolName }, credential);
      return { [HOST_CONTEXT_HEADER]: reveal(token), [HOST_ENGINE_CALL_HEADER]: toolUse };
    });
  }
  if (provider !== "codex")
    return yield* new T3ExchangeError({ message: "Unknown T3 MCP provider." });

  return Effect.fn("PeaMcp.bindCodexCall")(function* (meta: unknown, toolName: string) {
    // At the pin Codex can also receive T3CODE_THREAD_ID. Only its call metadata has the turn.
    const decoded = yield* Schema.decodeUnknownEffect(codexMeta)(meta);
    const { thread_id: thread, turn_id: turn } = decoded["x-codex-turn-metadata"];
    const token = yield* exchange({ kind: "codex", thread, turn, toolName }, secret);
    return {
      [HOST_CONTEXT_HEADER]: reveal(token),
      ...(decoded.callId ? { [HOST_ENGINE_CALL_HEADER]: decoded.callId } : {}),
    };
  });
});

async function startExternalMcp(hostBaseUrl?: string) {
  const client = new Client({ name: "pea-stdio", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${(hostBaseUrl ?? resolveHostBaseUrl()).replace(/\/$/, "")}/mcp`),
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
  // Each SDK side negotiates initialize; later messages retain ids, notifications and cancellation.
  // Replays reach the host again, so a detached result is never cached as the final receipt.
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
