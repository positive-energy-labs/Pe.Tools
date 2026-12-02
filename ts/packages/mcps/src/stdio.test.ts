import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  HOST_ENGINE_CALL_HEADER,
} from "@pe/host-contracts/contracts";
import {
  PE_AGENT_SHELL_VARIABLE,
  T3_CONTEXT_PATH,
  T3_CONTEXT_SECRET_HEADER,
  T3_CONTEXT_SECRET_VARIABLE,
  T3_PROVIDER_VARIABLE,
  contextFetch,
} from "@pe/runtime/context";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { Schema } from "effect";
import { startPeaMcp } from "./stdio.ts";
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
const connect = async (provider?: "codex" | "claude") => {
  vi.stubEnv(PE_AGENT_SHELL_VARIABLE, provider ? "t3" : undefined);
  vi.stubEnv(T3_PROVIDER_VARIABLE, provider);
  vi.stubEnv(T3_CONTEXT_SECRET_VARIABLE, provider ? "fixture-secret" : undefined);
  vi.stubEnv("T3CODE_THREAD_ID", "T3-thread-from-env");
  vi.stubEnv(HOST_CONTEXT_VARIABLE, "operator-context");
  const [server, transport] = InMemoryTransport.createLinkedPair();
  wire.transport = server;
  await startPeaMcp(host);
  const client = new Client({ name: "fixture", version: "1" });
  await client.connect(transport);
  return client;
};
const meta = (thread_id: string, turn_id: string, callId?: string) => ({
  "x-codex-turn-metadata": { thread_id, turn_id },
  ...(callId ? { callId } : {}),
});
const deferred = <T>() => Promise.withResolvers<T>();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a T3 shell without binding evidence refuses even an inherited operator context", async () => {
  vi.stubEnv(PE_AGENT_SHELL_VARIABLE, "t3");
  vi.stubEnv("T3CODE_THREAD_ID", "T3-thread-from-env");
  vi.stubEnv(T3_CONTEXT_SECRET_VARIABLE, undefined);
  vi.stubEnv(HOST_CONTEXT_VARIABLE, "operator-context");
  await expect(adoptTerminalContext()).rejects.toThrow(/T3/);
  expect(process.env[HOST_CONTEXT_VARIABLE]).toBeUndefined();
});

test("T3 shell stdio refuses an inherited operator context before opening a transport", async () => {
  vi.stubEnv(PE_AGENT_SHELL_VARIABLE, "t3");
  vi.stubEnv(T3_PROVIDER_VARIABLE, undefined);
  vi.stubEnv(HOST_CONTEXT_VARIABLE, "operator-context");
  await expect(startPeaMcp(host)).rejects.toThrow("A T3 shell cannot start pea mcp");
});

test("a desktop T3 Code thread keeps the operator context in shell and MCP calls", async () => {
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    expect(new URL(input).pathname).toBe("/probe");
    return Response.json({ context: new Headers(init?.headers).get(HOST_CONTEXT_HEADER) });
  });
  const client = await connect();
  try {
    await adoptTerminalContext();
    expect((await client.callTool({ name: "probe" })).content).toEqual([
      { type: "text", text: '{"context":"operator-context"}' },
    ]);
  } finally {
    await client.close();
  }
});

test("Codex calls bind both native IDs and concurrent calls keep their own context", async () => {
  const observed = deferred<void>();
  const release = deferred<void>();
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (new URL(input).pathname === T3_CONTEXT_PATH) {
      const evidence = JSON.parse(String(init?.body));
      requests.push(evidence);
      expect(headers.get(T3_CONTEXT_SECRET_HEADER)).toBe("fixture-secret");
      if (evidence.turn === "R1") {
        observed.resolve();
        await release.promise;
      }
      if (evidence.turn === "closed")
        return Response.json(
          { refusal: { code: "run.closed", detail: "This T3 run has ended." } },
          { status: 409 },
        );
      return Response.json({ context: evidence.turn });
    }
    expect(headers.has(T3_CONTEXT_SECRET_HEADER)).toBe(false);
    const call = headers.get(HOST_ENGINE_CALL_HEADER);
    return Response.json({ context: headers.get(HOST_CONTEXT_HEADER), ...(call ? { call } : {}) });
  });
  const client = await connect("codex");
  try {
    const first = client.callTool({ name: "probe", _meta: meta("T", "R1") });
    await observed.promise;
    // Codex 0.162.1 names the call; the host hears that name. A call without one has none.
    const second = await client.callTool({ name: "probe", _meta: meta("T", "R2", "call_R2") });
    expect(second.content).toEqual([{ type: "text", text: '{"context":"R2","call":"call_R2"}' }]);
    release.resolve();
    expect((await first).content).toEqual([{ type: "text", text: '{"context":"R1"}' }]);
    expect(await client.callTool({ name: "probe" })).toMatchObject({ isError: true });
    expect(await client.callTool({ name: "probe", _meta: meta("T", "closed") })).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("run.closed") }],
    });
    expect(requests).toEqual([
      { kind: "codex", thread: "T", turn: "R1", toolName: "probe" },
      { kind: "codex", thread: "T", turn: "R2", toolName: "probe" },
      { kind: "codex", thread: "T", turn: "closed", toolName: "probe" },
    ]);
  } finally {
    release.resolve();
    await client.close();
  }
});

test("Claude exchanges its startup identity and MCP cancellation aborts the bound host fetch", async () => {
  const started = deferred<AbortSignal>();
  const cancelled = deferred<void>();
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
    if (new URL(input).pathname === T3_CONTEXT_PATH) {
      const evidence = JSON.parse(String(init?.body));
      requests.push(evidence);
      const startup = evidence.kind === "claude-startup";
      expect(new Headers(init?.headers).get(T3_CONTEXT_SECRET_HEADER)).toBe(
        startup ? "fixture-secret" : "fixture-claude-thread",
      );
      if (startup) return Promise.resolve(Response.json({ context: "fixture-claude-thread" }));
      return Promise.resolve(Response.json({ context: "R1" }));
    }
    return new Promise((_resolve, reject) => {
      const signal = init!.signal!;
      expect(new Headers(init?.headers).get(HOST_CONTEXT_HEADER)).toBe("R1");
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
    });
  });
  const client = await connect("claude");
  try {
    expect(requests).toEqual([{ kind: "claude-startup", thread: "T3-thread-from-env" }]);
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
    expect(requests[1]).toEqual({
      kind: "claude",
      thread: "T3-thread-from-env",
      toolName: "probe",
      toolUse: "toolu_fixture",
    });
  } finally {
    await client.close();
  }
});
