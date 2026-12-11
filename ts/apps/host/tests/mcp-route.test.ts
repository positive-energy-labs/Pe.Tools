import { findCredential, reveal } from "@pe/host-contracts/credential-read";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { journalAt } from "./effect-test.ts";
import { receiptGoldenEnvelope } from "../../../packages/host-contracts/tests/agent/receipt-fixture.ts";
import { machineFixture } from "../../../packages/host-contracts/tests/agent/machine-fixture.ts";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { Layer, Effect, Deferred } from "effect";
import { NodeHttpServer } from "@effect/platform-node";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostHog } from "posthog-node";
import { createReceiptExport, type ReceiptExporter } from "../src/receipt-export.ts";
import { HttpRouter } from "effect/http";
import { buildCapabilities } from "@pe/mcps";
import type { HostOperationDefinition } from "@pe/host-contracts/contracts";
import type { InvocationContext } from "@pe/runtime/context";
import { createPeaMcpServer } from "@pe/mcps/server";
import { createMcpDoor, mcpRoute } from "../src/mcp-route.ts";
import { requestIdentityLayer, type IdentityOptions } from "../src/request-identity.ts";
import { withInvocationContext } from "@pe/runtime/context";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import { callerOf, mintContext as registeredMintContext, retireContext } from "../src/control.ts";
import { fakeT3RunSource } from "./t3-run-source.ts";
function retireContextFromHeader(header: string) {
  const token = findCredential(header);
  if (token) retireContext(token);
}
const mintContext = (...args: Parameters<typeof registeredMintContext>) =>
  reveal(registeredMintContext(...args));

const base = "http://127.0.0.1:5180";
const version = "2025-11-25";
const local = { host: "127.0.0.1:5180" };
const options: IdentityOptions = {
  port: () => 5180,
  frontendOrigin: undefined,
};
const operations: HostOperationDefinition[] = [
  {
    key: "pod.list",
    intent: "Read",
    subject: "None",
    touches: "Metadata",
    effect: "Read",
    cardinality: "One",
    costTier: "Cheap",
    needs: "nothing",
  },
  {
    key: "pod.member.write",
    intent: "Mutate",
    subject: "None",
    touches: "Metadata",
    effect: "SessionWrite",
    cardinality: "One",
    costTier: "Cheap",
    needs: "nothing",
  },
];
const dispose: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(dispose.splice(0).map((close) => close()));
  vi.unstubAllGlobals();
});

async function fixture(
  telemetry?: ReceiptExporter,
  resolvePeaBearer?: IdentityOptions["resolvePeaBearer"],
) {
  if (!telemetry) {
    const root = mkdtempSync(join(tmpdir(), "pe-mcp-local-"));
    telemetry = createReceiptExport({
      journal: journalAt(join(root, "journal.json"), Date.now),
      root: stateFixture(root),
      stamps: { host: null, web: null },
    });
    const exporter = telemetry;
    dispose.push(async () => {
      await exporter.close();
      rmSync(root, { recursive: true, force: true });
    });
  }
  const seen: Array<{ path: string; login: string | null }> = [];
  const handle = async (input: Request | URL | string, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const login = new Headers(init?.headers).get("tailscale-user-login");
    seen.push({ path: url.pathname, login });
    if (url.pathname === "/pe/capabilities")
      return Response.json({
        at: new Date(0).toISOString(),
        sources: {},
        diagnostics: [],
        machine: machineFixture(),
        capabilities: buildCapabilities({ ops: operations, routes: [], packages: [], skills: [] }),
      });
    if (url.pathname === "/ops") return Response.json({ operations });
    if (url.pathname === "/call") return Response.json({ login });
    throw Error(`Unexpected fixture request ${url}`);
  };
  const backend = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const response = await handle(new URL(req.url!, base), {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: Buffer.concat(chunks).toString(),
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    })().catch((error) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const address = backend.address();
  if (!address || typeof address === "string") throw Error("fixture has no TCP port");
  const hostBase = `http://127.0.0.1:${address.port}`;
  dispose.push(async () => {
    backend.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      backend.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const server = createServer();
  const port = () => {
    const a = server.address();
    return a && typeof a !== "string" ? a.port : 0;
  };
  // effect-edge: island, phase 5
  const latch = Effect.runSync(Deferred.make<void>());
  // effect-edge: island, phase 5
  const done = Effect.runPromise(
    Effect.raceFirst(
      Layer.launch(
        HttpRouter.serve(
          Layer.mergeAll(
            requestIdentityLayer({
              ...options,
              port,
              frontendOrigin: Effect.succeed(undefined),
              resolvePeaBearer,
            }),
            mcpRoute(() => hostBase, telemetry),
          ),
          { disableLogger: true },
        ).pipe(Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 }))),
      ),
      Deferred.await(latch),
    ),
  );
  for (let i = 0; !port() && i < 200; i++) await new Promise((r) => setTimeout(r, 10));
  const mcpBase = `http://127.0.0.1:${port()}`;
  dispose.push(async () => {
    // effect-edge: island, phase 5
    Effect.runSync(Deferred.succeed(latch, undefined));
    server.closeAllConnections();
    await done.catch(() => {});
  });
  // Node fetch drops an overridden Host. Native HTTP carries the tailnet authority verbatim.
  const send = (
    body: unknown,
    headers: Record<string, string> = local,
    method = "POST",
    signal?: AbortSignal,
  ) =>
    new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        `${mcpBase}/pe/mcp`,
        {
          method,
          signal,
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            ...headers,
            ...(headers.host === local.host ? { host: `127.0.0.1:${port()}` } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          response.on("end", () =>
            resolve(
              new Response(
                response.statusCode === 204 || response.statusCode === 202
                  ? null
                  : Buffer.concat(chunks),
                {
                  status: response.statusCode,
                  headers: response.headers as Record<string, string>,
                },
              ),
            ),
          );
        },
      );
      req.on("error", reject);
      req.end(method === "POST" ? JSON.stringify(body) : undefined);
    });
  const init = async (headers: Record<string, string> = local) => {
    const response = await send(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: "wave4", version: "1" },
        },
      },
      headers,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty("result.protocolVersion", version);
    expect(response.headers.get("mcp-session-id")).toBeTruthy();
    const session = {
      ...headers,
      "mcp-session-id": response.headers.get("mcp-session-id")!,
      "mcp-protocol-version": version,
    };
    expect(
      (await send({ jsonrpc: "2.0", method: "notifications/initialized" }, session)).status,
    ).toBe(202);
    return session;
  };
  const call = (
    name: string,
    args: object,
    headers: Record<string, string>,
    id = 3,
    signal?: AbortSignal,
  ) =>
    send(
      { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
      headers,
      "POST",
      signal,
    );
  return {
    hostBase,
    send,
    init,
    call,
    seen,
  };
}

test("initialize ignores x-pe-thread and retains only a verified caller context", async () => {
  const contexts: InvocationContext[] = [];
  const door = createMcpDoor(
    () => base,
    async (context) => {
      contexts.push(context);
      return createPeaMcpServer(context);
    },
  );
  dispose.push(() => door.close());
  const t3 = fakeT3RunSource();
  const bearer = t3.register({ thread: "own-thread", turn: "turn-1" });
  const peaCaller = await t3.resolve(bearer);
  if (!peaCaller) throw Error("Expected Pea caller from T3 bearer");
  const terminal = mintContext({ kind: "human", via: "cli" });
  try {
    const attempts: Array<{
      caller: InvocationContext["caller"];
      headers: Record<string, string>;
    }> = [
      {
        caller: { kind: "anonymous" },
        headers: { "x-pe-thread": "foreign-thread" },
      },
      {
        caller: peaCaller,
        headers: { authorization: `Bearer ${bearer}`, "x-pe-thread": "foreign-thread" },
      },
      (() => {
        const headers = { "x-pe-context": terminal };
        const identity = callerOf({ kind: "local" }, headers);
        if ("refusal" in identity) throw Error(identity.refusal.detail);
        return { caller: identity.caller, headers };
      })(),
    ];
    for (const { caller, headers } of attempts) {
      const response = await withInvocationContext(
        { principal: { kind: "local" }, caller, headers: {} },
        () =>
          door.fetch(
            new Request(`${base}/pe/mcp`, {
              method: "POST",
              headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                ...headers,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: version,
                  capabilities: {},
                  clientInfo: { name: "external", version: "1" },
                },
              }),
            }),
          ),
      );
      expect(response.status).toBe(200);
    }
    expect(contexts[0]!.caller).toMatchObject({ kind: "external-mcp" });
    // A Pea caller keeps the identity request admission gave it; the door mints nothing for it.
    expect(contexts[1]!.caller).toMatchObject({ kind: "pea", thread: "own-thread" });
    expect(contexts[1]!.headers).toEqual({});
    expect(contexts[2]!.caller).toMatchObject({ kind: "external-mcp" });
    expect(contexts.every((context) => !("x-pe-thread" in context.headers!))).toBe(true);
    await door.close();
    expect(await t3.resolve(bearer)).toMatchObject({ kind: "pea", thread: "own-thread" });
  } finally {
    retireContextFromHeader(terminal);
  }
});

test("an MCP session cannot borrow another thread's context on the same local principal", async () => {
  const t3 = fakeT3RunSource();
  const f = await fixture(undefined, t3.resolve);
  const first = t3.bearerHeaders({ thread: "first", turn: "t1" });
  const second = t3.bearerHeaders({ thread: "second", turn: "t2" });
  const session = await f.init({ ...local, ...first });
  expect(
    (await f.send({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { ...session, ...second }))
      .status,
  ).toBe(403);
});

test("real HTTP MCP schemas/results match off/on; the adapter never sends directly or exports sentinel content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-mcp-analytics-"));
  const journal = journalAt(join(dir, "journal.json"), Date.now);
  const sent: { properties: Record<string, unknown>; event: string }[] = [];
  const client = new PostHog("test-ingest", {
    flushInterval: 0,
    disableGeoip: true,
    enableExceptionAutocapture: false,
  });
  const capture = vi.spyOn(client, "capture");
  const exporter = createReceiptExport({
    journal,
    root: stateFixture(dir),
    stamps: { host: { ...receiptGoldenEnvelope.stamp!, component: "host" }, web: null },
    client,
    send: async (e) => {
      sent.push(e);
    },
  });
  try {
    const off = await fixture(
      createReceiptExport({ journal, root: stateFixture(dir), stamps: { host: null, web: null } }),
    );
    const on = await fixture(exporter);
    const a = await off.init(local);
    const b = await on.init(local);
    const list = (f: Awaited<ReturnType<typeof fixture>>, session: Record<string, string>) =>
      f.send({ jsonrpc: "2.0", id: 20, method: "tools/list" }, session).then((r) => r.text());
    expect(await list(on, b)).toEqual(await list(off, a));
    const read = (f: Awaited<ReturnType<typeof fixture>>, session: Record<string, string>) =>
      f
        .call(
          "pe_read",
          { key: "op:pod.list", input: { sentinel: "PRIVATE_ARGUMENT" } },
          session,
          21,
        )
        .then((r) => r.text());
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    expect(await read(on, b)).toEqual(await read(off, a));
    const failed = (f: Awaited<ReturnType<typeof fixture>>, session: Record<string, string>) =>
      f.call("pe_read", { key: "PRIVATE_RESULT" }, session, 22).then((r) => r.text());
    expect(await failed(on, b)).toEqual(await failed(off, a));
    clock.mockRestore();
    await expect.poll(() => sent.filter((e) => e.event === "$mcp_tool_call").length).toBe(2);
    await expect.poll(() => sent.filter((e) => e.event === "$exception").length).toBe(1);
    expect(capture).not.toHaveBeenCalled();
    expect(JSON.stringify(sent)).not.toMatch(
      /PRIVATE_|parameters|response|intent|conversation_id|llm_model|user-agent/,
    );
    const usage = sent.filter((e) => e.event === "$mcp_tool_call");
    expect(usage[0]!.properties).toMatchObject({
      $mcp_tool_name: "pe_read",
      $mcp_is_error: false,
      $mcp_input_keys: ["input", "key"],
      component: "host",
    });
    expect(usage[1]!.properties.$mcp_is_error).toBe(true);
    expect(sent.find((e) => e.event === "$exception")!.properties.request_id).toBe(
      usage[1]!.properties.request_id,
    );
    expect(usage[0]!.properties.$session_id).not.toBe(usage[0]!.properties.process_session_id);
    expect(sent).toHaveLength(4);
  } finally {
    await exporter.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
