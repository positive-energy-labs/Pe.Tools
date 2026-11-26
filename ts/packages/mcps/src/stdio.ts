import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createPeaMcpServer, type T3ContextRequest } from "./server.ts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { HOST_CONTEXT_HEADER, HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { resolveHostBaseUrl } from "./shared/host-config.ts";
import {
  T3_CONTEXT_PATH,
  T3_CONTEXT_SECRET_HEADER,
  T3_CONTEXT_SECRET_VARIABLE,
  T3_PROVIDER_VARIABLE,
  contextFetch,
} from "@pe/runtime/context";
import { Effect, Option, Schema } from "effect";

/** Harness stdio carries PE_CONTEXT; external stdio initializes at the host's one MCP door. */
export async function startPeaMcp(hostBaseUrl?: string) {
  const context = process.env[HOST_CONTEXT_VARIABLE]?.trim();
  const provider = process.env[T3_PROVIDER_VARIABLE];
  if (!provider && !context) return startExternalMcp(hostBaseUrl);
  const base = hostBaseUrl ?? resolveHostBaseUrl();
  const server = await createPeaMcpServer(
    {
      hostBaseUrl: base,
      headers: context && !provider ? { [HOST_CONTEXT_HEADER]: context } : {},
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
});
const claudeMeta = Schema.Struct({ "claudecode/toolUseId": Schema.NonEmptyString });
const exchanged = Schema.Struct({ context: Schema.NonEmptyString });
const refusal = Schema.Struct({
  refusal: Schema.Struct({ code: Schema.String, detail: Schema.String }),
});
class T3ExchangeError extends Schema.TaggedError<T3ExchangeError>()("T3ExchangeError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

const t3CallBinding = Effect.fn("PeaMcp.t3CallBinding")(function* (base: string, provider: string) {
  const secret = process.env[T3_CONTEXT_SECRET_VARIABLE]?.trim();
  if (!secret)
    return yield* new T3ExchangeError({ message: "T3 context exchange has no credential." });
  const exchange = Effect.fn("PeaMcp.exchangeT3Context")(function* (
    evidence: T3ContextRequest,
    credential: string,
  ) {
    const { response, body } = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(new URL(T3_CONTEXT_PATH, base), {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json", [T3_CONTEXT_SECRET_HEADER]: credential },
          body: JSON.stringify(evidence),
          signal,
        });
        const body: unknown = response.ok
          ? await response.json()
          : await response.json().catch(() => undefined);
        return { response, body };
      },
      catch: (cause) => new T3ExchangeError({ message: "T3 context exchange failed.", cause }),
    });
    if (!response.ok) {
      const problem = Schema.decodeUnknownOption(refusal)(body);
      const detail = Option.isSome(problem)
        ? ` ${problem.value.refusal.code}: ${problem.value.refusal.detail}`
        : "";
      return yield* new T3ExchangeError({
        message: `T3 context refused: ${response.status}${detail}`,
      });
    }
    return (yield* Schema.decodeUnknownEffect(exchanged)(body)).context;
  });

  if (provider === "claude") {
    const thread = process.env.T3CODE_THREAD_ID?.trim();
    if (!thread)
      return yield* new T3ExchangeError({
        message: "Claude MCP launch has no T3 thread identity.",
      });
    const credential = yield* exchange({ kind: "claude-startup", thread }, secret);
    return Effect.fn("PeaMcp.bindClaudeCall")(function* (meta: unknown) {
      const { "claudecode/toolUseId": toolUse } =
        yield* Schema.decodeUnknownEffect(claudeMeta)(meta);
      return {
        [HOST_CONTEXT_HEADER]: yield* exchange({ kind: "claude", thread, toolUse }, credential),
      };
    });
  }
  if (provider !== "codex")
    return yield* new T3ExchangeError({ message: "Unknown T3 MCP provider." });

  return Effect.fn("PeaMcp.bindCodexCall")(function* (meta: unknown) {
    // At the pin Codex can also receive T3CODE_THREAD_ID. Only its call metadata has the turn.
    const decoded = yield* Schema.decodeUnknownEffect(codexMeta)(meta);
    const { thread_id: thread, turn_id: turn } = decoded["x-codex-turn-metadata"];
    return { [HOST_CONTEXT_HEADER]: yield* exchange({ kind: "codex", thread, turn }, secret) };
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
