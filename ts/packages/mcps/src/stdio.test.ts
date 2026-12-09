import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { Caller } from "@pe/host-contracts/agent";
import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  HOST_ENGINE_CALL_HEADER,
} from "@pe/host-contracts/contracts";
import { PE_AGENT_SHELL_VARIABLE, contextFetch, type InvocationContext } from "@pe/runtime/context";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { Schema } from "effect";
import { startPeaMcp } from "./stdio.ts";
import { createPeaMcpServer } from "./server.ts";
import { adoptTerminalContext } from "./shared/host-config.ts";

const wire = vi.hoisted(() => ({ transport: undefined as InMemoryTransport | undefined }));
vi.mock("@modelcontextprotocol/server/stdio", () => ({
  StdioServerTransport: class {
    constructor() {
      return wire.transport!;
    }
  },
}));
vi.mock("./pea/index.ts", () => ({
  peaProductTools: {
    probe: {
      id: "probe",
      description: "Check the bound host",
      inputSchema: Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(Schema.Struct({}))),
      execute: async () => (await contextFetch("http://127.0.0.1:1234/probe")).json(),
    },
  },
}));

const host = "http://127.0.0.1:1234";
const deferred = <T>() => Promise.withResolvers<T>();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a T3 shell adopts no operator context: it reads only, and Pea writes through MCP", async () => {
  vi.stubEnv(PE_AGENT_SHELL_VARIABLE, "t3");
  vi.stubEnv(HOST_CONTEXT_VARIABLE, "operator-context");
  await adoptTerminalContext();
  expect(process.env[HOST_CONTEXT_VARIABLE]).toBeUndefined();
});

test("T3 shell stdio refuses an inherited operator context before opening a transport", async () => {
  vi.stubEnv(PE_AGENT_SHELL_VARIABLE, "t3");
  vi.stubEnv(HOST_CONTEXT_VARIABLE, "operator-context");
  await expect(startPeaMcp(host)).rejects.toThrow("A T3 shell cannot start pea mcp");
});

test("an operator terminal's pea mcp keeps its context in every call", async () => {
  vi.stubEnv(PE_AGENT_SHELL_VARIABLE, undefined);
  vi.stubEnv(HOST_CONTEXT_VARIABLE, "operator-context");
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    expect(new URL(input).pathname).toBe("/probe");
    return Response.json({ context: new Headers(init?.headers).get(HOST_CONTEXT_HEADER) });
  });
  const [server, transport] = InMemoryTransport.createLinkedPair();
  wire.transport = server;
  await startPeaMcp(host);
  const client = new Client({ name: "fixture", version: "1" });
  await client.connect(transport);
  try {
    expect((await client.callTool({ name: "probe" })).content).toEqual([
      { type: "text", text: '{"context":"operator-context"}' },
    ]);
  } finally {
    await client.close();
  }
});

/** A T3 thread's session as `/pe/mcp` holds it: the caller moves with T3's live turn. */
const t3Session = async () => {
  const pea = (turn: string): Caller => ({
    kind: "pea",
    context: `t3:T:${turn}`,
    thread: "T",
    run: { thread: "T", turn },
    root: { thread: "T", turn },
  });
  const context: { -readonly [K in keyof InvocationContext]: InvocationContext[K] } = {
    hostBaseUrl: host,
    caller: pea("R1"),
    headers: { authorization: "Bearer thread-bearer" },
    admissions: new Map(),
    running: new Map(),
  };
  const server = await createPeaMcpServer(context);
  const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
  await server.connect(serverEnd);
  const client = new Client({ name: "t3", version: "1" });
  await client.connect(clientEnd);
  return { client, context, pea };
};

// Moved from the deleted `/t3/context` exchange tests: the engine's own call name still reaches the
// host, now beside T3's bearer instead of a Pe-minted context, and each call stands on the live turn.
test("each T3 call carries the thread bearer, the engine's call id, and the turn live when it arrives", async () => {
  const seen: Array<Record<string, string | null>> = [];
  vi.stubGlobal("fetch", async (_input: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      authorization: headers.get("authorization"),
      call: headers.get(HOST_ENGINE_CALL_HEADER),
      context: headers.get(HOST_CONTEXT_HEADER),
    });
    return Response.json({ ok: true });
  });
  const { client, context, pea } = await t3Session();
  try {
    await client.callTool({ name: "probe", _meta: { "claudecode/toolUseId": "toolu_1" } });
    context.caller = pea("R2");
    await client.callTool({ name: "probe", _meta: { callId: "call_2" } });
    // A call without an engine name (older Codex) carries none; nothing invents one.
    await client.callTool({ name: "probe" });
    expect(seen).toEqual([
      { authorization: "Bearer thread-bearer", call: "toolu_1", context: null },
      { authorization: "Bearer thread-bearer", call: "call_2", context: null },
      { authorization: "Bearer thread-bearer", call: null, context: null },
    ]);
  } finally {
    await client.close();
  }
});

test("MCP cancellation aborts the bound host fetch of a T3 call", async () => {
  const started = deferred<AbortSignal>();
  const cancelled = deferred<void>();
  vi.stubGlobal(
    "fetch",
    (_input: string | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init!.signal!;
        expect(new Headers(init?.headers).get(HOST_ENGINE_CALL_HEADER)).toBe("toolu_fixture");
        signal.addEventListener(
          "abort",
          () => {
            cancelled.resolve();
            reject(signal.reason);
          },
          { once: true },
        );
        started.resolve(signal);
      }),
  );
  const { client } = await t3Session();
  try {
    const controller = new AbortController();
    const call = client.callTool(
      { name: "probe", _meta: { "claudecode/toolUseId": "toolu_fixture" } },
      { signal: controller.signal },
    );
    const failure = expect(call).rejects.toBeDefined();
    const signal = await started.promise;
    controller.abort();
    await failure;
    await cancelled.promise;
    expect(signal.aborted).toBe(true);
  } finally {
    await client.close();
  }
});
