import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { normalizePeError } from "@pe/host-contracts/pe-api";
import { machineFixture } from "../../../../packages/agent-contracts/tests/machine-fixture.ts";
import { join } from "node:path";
import { checkoutRootFrom } from "@pe/host-contracts/service-identity";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  address,
  documentRows,
  familiesRouteState,
  type CapabilityCatalog,
  type ThreadHead,
  emptyThreadHead,
} from "@pe/agent-contracts";
import {
  buildCapabilities,
  createCapabilityCatalogSource,
} from "../../../../packages/mcps/src/pea/capabilities.ts";
import { builtinPeaSkillSnapshots } from "../../../../packages/mcps/src/pea/skill-publication.ts";
import type { PackageProjection } from "@pe/agent-contracts";
import { peDo, peRead, peFind } from "../../../../packages/mcps/src/pea/capability-tools.ts";

import { nativeFixture as workFixture } from "../fans/fans-work-fixture.ts";
import { closedFan, recordedTables } from "@pe/fans-host/tests/closed-fan.fixture";
import { elementSubject } from "@pe/ducts-domain/work-subject";
import { commands } from "@pe/mcps/product-actions";
import { fakeRuntimeHost } from "../../../../packages/mcps/tests/runtime-host-fixture.ts";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { contextFetch, withInvocationContext } from "@pe/runtime/context";
import { createMcpDoor } from "../../src/mcp-route.ts";
import { projectRouteRead } from "../../src/reads/routes.ts";
import { routeRegistry } from "../../src/routes.generated.ts";
import { z } from "zod";
import { fixture as readDoor } from "../host-read-graph.test-support.ts";
import {
  admitCrossing,
  bindControl,
  callerOf,
  mintContext,
  retireContext,
} from "../../src/control.ts";
import { Refused } from "@pe/host-internal/refused";

const ops = hostOpCatalog.filter((op) =>
  [
    "revit.catalog.loaded-families",
    "scripting.execute",
    "families.plan",
    "families.capture",
  ].includes(op.key),
);

const packages: PackageProjection[] = [
  {
    id: "sheets",
    folder: "sheets",
    diagnostics: [],
    members: [{ path: "src/Rename.cs", sha256: "a".repeat(64), sizeBytes: 1 }],
    contributions: [
      {
        key: "script:@sheets/src/Rename.cs",
        sourcePath: "src/Rename.cs",
        title: "Sheet tools: Rename sheets",
        description: "",
      },
    ],
  },
];
const admittedSkills = builtinPeaSkillSnapshots();

test("host route read joins the fans field and losses input to their real schemas", () => {
  const host = routeRegistry.fans!.host;
  const graph = projectRouteRead(host);
  const fan = host.data.fields.fan!;
  if (!("schema" in fan)) throw Error("fans must declare its field schema");
  expect(graph.fields.fan).toMatchObject({
    schema: z.toJSONSchema(host.schemas[fan.schema]!, { io: "input" }),
  });
  expect(graph.verbs.losses!.input).toEqual(z.toJSONSchema(commands["sheet.apply"].input));
  expect(() => projectRouteRead({ ...host, schemas: {} })).toThrow("missing field schema");
});

function catalog(routes = [familiesRouteState]): CapabilityCatalog {
  return {
    at: "2026-09-04T00:00:00.000Z",
    machine: machineFixture([{ session: "b1", documents: null }]),
    sources: { catalog: "ok" },
    diagnostics: [],
    capabilities: buildCapabilities({
      ops,
      routes,
      packages,
      skills: admittedSkills,
    }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("contextFetch carries the process token, isolates bound MCP contexts, and keeps foreign origins free of caller identity", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  vi.stubEnv("PE_CONTEXT", "process-context");
  const seen: Array<{ url: string; token: string | null }> = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: input instanceof Request ? input.url : String(input),
      token: new Headers(init?.headers).get("x-pe-context"),
    });
    return Response.json({});
  });
  await contextFetch("http://127.0.0.1:9/actions", { method: "POST" });
  await Promise.all(
    ["one", "two"].map((token) =>
      withInvocationContext(
        { hostBaseUrl: "http://127.0.0.1:9", headers: { "x-pe-context": token } },
        async () => {
          await contextFetch("http://127.0.0.1:9/pe/capabilities");
          await contextFetch("https://docs.example/test");
        },
      ),
    ),
  );
  expect(
    seen
      .filter((request) => request.url.startsWith("http://127.0.0.1"))
      .map((request) => request.token),
  ).toEqual(["process-context", "one", "two"]);
  expect(
    seen
      .filter((request) => request.url.startsWith("https://docs.example"))
      .map((request) => request.token),
  ).toEqual([null, null]);
});

test.each(["http", "stdio"])(
  "F-a %s: an MCP-only client reads documents and refuses every write until pairing",
  async (transport) => {
    vi.stubEnv("PE_CONTEXT", "");
    const user = fixtureDocumentKey("you/a");
    const own = fixtureDocumentKey("pea/copy");
    const other = fixtureDocumentKey("you/b");
    const head: ThreadHead = {
      revision: 7,
      targets: [
        {
          request: { kind: "document", key: user },
          admission: {
            lifetime: { key: user, fence: fixtureFence({ incarnationId: "you", openId: "a" }) },
            revision: 7,
            at: new Date().toISOString(),
            via: "local",
          },
        },
      ],
    };
    bindControl({
      acquired: (ref) => (ref.key === own ? "acq-copy" : null),
      acquiredSession: (session) => (session === "pea" ? "acq-pea" : null),
      heads: () => head,
    });
    const nativeOps = [
      ...ops,
      {
        subject: "None",
        touches: "Metadata",
        effect: "Read",
        cardinality: "One",
        costTier: "Cheap" as const,
        key: "revit.context.view-image",
        intent: "Read" as const,
        needs: "document" as const,
      },
    ];
    const opens = [
      { key: user, session: "you", openId: "a" },
      { key: own, session: "pea", openId: "copy" },
      { key: other, session: "you", openId: "b" },
    ];
    const sessions = opens.map((ref) => ({
      sessionId: ref.session,
      sdkSessionId: `sdk-${ref.session}`,
      custody: "controlled" as const,
      connected: true,
      openDocuments: [
        {
          openId: ref.openId,
          key: ref.key,
          fence: fixtureFence({ incarnationId: ref.session, openId: ref.openId }),
          address: `C:/Models/${ref.openId}.rvt`,
          title: ref.openId,
          isActive: true,
          isFamilyDocument: false,
        },
      ],
    }));
    // One inventory row per session, including both user documents.
    sessions[0]!.openDocuments.push(sessions.pop()!.openDocuments[0]!);
    const image = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const capturePath = `/captures/${createHash("sha256").update(image).digest("hex")}.png`;
    const writes: Array<{ caller: unknown; target: unknown; basis: unknown }> = [];
    const reads: Array<{ key: string; documentKey: string }> = [];
    const tokens = new Set<string>();
    const rows = new Map<string, unknown>();
    let hostBase = "";
    const door = createMcpDoor(() => hostBase);
    const backend = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString();
        const headers = Object.fromEntries(
          Object.entries(req.headers).map(([key, value]) => [
            key,
            Array.isArray(value) ? value.join(",") : (value ?? ""),
          ]),
        );
        const identity = callerOf({ kind: "local" }, headers);
        if ("refusal" in identity) return Response.json(identity, { status: 403 });
        if (headers["x-pe-context"]) tokens.add(headers["x-pe-context"]);
        const url = new URL(req.url!, hostBase);
        if (url.pathname === "/mcp")
          return withInvocationContext(
            { principal: { kind: "local" }, caller: identity.caller, headers: {} },
            () =>
              door.fetch(
                new Request(url, { method: req.method, headers, ...(body ? { body } : {}) }),
              ),
          );
        if (url.pathname === "/pe/scope/self")
          return identity.caller.kind === "pea"
            ? Response.json({ thread: identity.caller.thread, ...head })
            : Response.json({ error: "no thread" }, { status: 404 });
        if (url.pathname === "/pe/capabilities")
          return Response.json({
            at: new Date().toISOString(),
            machine: machineFixture(
              sessions.map((s) => ({ session: s.sessionId, documents: s.openDocuments })),
            ),
            sources: {},
            diagnostics: [],
            capabilities: buildCapabilities({
              ops: nativeOps,
              routes: [],
              packages: [],
              skills: [],
            }),
          });
        if (url.pathname === "/ops") return Response.json({ operations: nativeOps });
        if (url.pathname === capturePath)
          return new Response(image, { headers: { "content-type": "image/png" } });
        if (url.pathname === "/call") {
          const { key } = JSON.parse(body);
          if (key === "bridge.sessions.list") return Response.json({ sessions });
          const documentKey = decodeURIComponent(headers["x-pe-document-key"] ?? "");
          if (!sessions.some((row) => row.openDocuments.some((doc) => doc.key === documentKey)))
            return Response.json({ error: "document-closed" }, { status: 409 });
          reads.push({ key, documentKey });
          return key === "revit.context.view-image"
            ? Response.json(
                {
                  view: { label: "User view" },
                  lens: { basis: "UserView", viewId: 1 },
                  hidden: [],
                  byteSize: image.length,
                  width: 1500,
                  height: 1500,
                },
                { headers: { "x-pe-capture-id": "f-a", "x-pe-capture-url": capturePath } },
              )
            : Response.json({ families: 3 });
        }
        if (url.pathname === "/actions") {
          if (req.method !== "POST")
            return Response.json(
              rows.has(url.searchParams.get("id")!) ? [rows.get(url.searchParams.get("id")!)] : [],
            );
          const { input, ...admission } = JSON.parse(body);
          try {
            const basis = admitCrossing(identity.caller, admission.target, "/actions");
            writes.push({ caller: identity.caller, target: admission.target, basis });
            const row = {
              ...admission,
              caller: identity.caller,
              basis,
              input,
              state: "succeeded",
              result: { status: "Succeeded" },
              steps: [],
              prepared: { state: "unprepared" },
              recovery: [],
              startedAt: new Date().toISOString(),
            };
            rows.set(admission.id, row);
            return Response.json(row);
          } catch (error) {
            if (!(error instanceof Refused)) throw error;
            return Response.json(
              {
                error: error.message,
                message: error.message,
                refusal: error.refusal,
                notDispatched: true,
              },
              { status: 403 },
            );
          }
        }
        throw Error(`Unexpected fake host request ${url}`);
      })()
        .then(normalizePeError)
        .then(async (response) => {
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(Buffer.from(await response.arrayBuffer()));
        })
        .catch((error) => {
          res.writeHead(500);
          res.end(String(error));
        });
    });
    backend.listen(0, "127.0.0.1");
    await once(backend, "listening");
    const bound = backend.address();
    if (!bound || typeof bound === "string") throw Error("No fake host port");
    hostBase = fakeRuntimeHost(`http://127.0.0.1:${bound.port}`);
    const clients: Client[] = [];
    const peaToken = mintContext({ kind: "pea", thread: "chat" });
    try {
      const connect = async (headers: Record<string, string>) => {
        const client = new Client({ name: "f-a", version: "1" });
        clients.push(client);
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${hostBase}/mcp`), {
            requestInit: { headers },
          }),
        );
        return client;
      };
      const client =
        transport === "http"
          ? await connect({ "x-pe-thread": "chat" })
          : new Client({ name: "f-a", version: "1" });
      if (transport === "stdio") {
        clients.push(client);
        const root = checkoutRootFrom(import.meta.dirname)!;
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [
              join(root, "ts/node_modules/jiti/lib/jiti-cli.mjs"),
              join(root, "ts/apps/pea/src/main.ts"),
              "mcp",
              "--host",
              hostBase,
            ],
            env: {
              ...(Object.fromEntries(
                Object.entries(process.env).filter(([, value]) => typeof value === "string"),
              ) as Record<string, string>),
              PE_CONTEXT: "",
            },
            stderr: "pipe",
          }),
        );
      }
      const { tools } = await client.listTools();
      expect(tools.find(({ name }) => name === "capture_view")?.inputSchema.required).toContain(
        "documentKey",
      );
      const call = (name: string, args: Record<string, unknown>) =>
        client.callTool({ name, arguments: args });
      const read = await call("pe_read", {
        key: "op:revit.catalog.loaded-families",
        target: { kind: "document", key: user },
      });
      expect(read.isError, JSON.stringify(read)).not.toBe(true);
      const captured = await call("capture_view", {
        documentKey: user,
      });
      expect(captured.isError, JSON.stringify(captured)).not.toBe(true);
      expect(captured.content).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "image" })]),
      );
      const beforeInvalid = reads.length;
      const invalidCapture = await call("capture_view", {
        documentKey: fixtureDocumentKey("C:/Models/a.rvt"),
      });
      expect(invalidCapture.isError).toBe(true);
      expect(reads).toHaveLength(beforeInvalid);
      const refused = await call("pe_do", {
        key: "op:scripting.execute",
        target: { kind: "document", key: user },
        input: { scriptContent: "WriteLine(1);" },
      });
      expect(JSON.stringify(refused)).toContain("grant.context-cannot-hold");
      expect(writes).toEqual([]);
      const moved = await call("target_set", {
        add: { kind: "document", key: user },
      });
      expect(moved.isError).toBe(true);
      expect(JSON.stringify(moved)).toContain("grant.required");
      const result = await call("pe_do", {
        key: "op:scripting.execute",
        target: { kind: "document", key: own },
        input: { scriptContent: "WriteLine(1);" },
      });
      expect(JSON.stringify(result)).toContain("grant.context-cannot-hold");
      expect(writes).toEqual([]);
      expect(reads).toEqual(
        expect.arrayContaining([{ key: "revit.context.view-image", documentKey: user }]),
      );
      expect(tokens.size).toBe(1);
      // Chat keeps its one target, writes it and Pea's detours, and refuses another user lifetime under Guarded.
      const chat = await connect({ "x-pe-context": peaToken });
      const beforeNamedCapture = reads.length;
      expect(
        (
          await chat.callTool({
            name: "capture_view",
            arguments: {
              documentKey: fixtureDocumentKey("C:/Models/copy.rvt"),
            },
          })
        ).isError,
      ).toBe(true);
      expect(reads).toHaveLength(beforeNamedCapture);
      expect(
        (
          await chat.callTool({
            name: "capture_view",
            arguments: { documentKey: own },
          })
        ).isError,
      ).not.toBe(true);
      expect((await chat.callTool({ name: "capture_view", arguments: {} })).isError).toBe(true);
      expect(
        (await chat.callTool({ name: "capture_view", arguments: { documentKey: user } })).isError,
      ).not.toBe(true);
      expect(reads.slice(-2)).toEqual([
        { key: "revit.context.view-image", documentKey: own },
        { key: "revit.context.view-image", documentKey: user },
      ]);
      const chatCall = (ref?: typeof user) =>
        chat.callTool({
          name: "pe_do",
          arguments: {
            key: "op:scripting.execute",
            ...(ref ? { target: { kind: "document", key: ref } } : {}),
          },
        });
      expect(
        JSON.parse(((await chatCall(other)).content as Array<{ text: string }>)[0]!.text),
      ).toMatchObject({ ok: true });
      const omitted = await chatCall();
      expect(omitted.isError).toBe(true);
      expect((omitted.content as Array<{ text: string }>)[0]!.text).toContain("missing");
      const answer = await chatCall(own);
      expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
      expect(JSON.parse((answer.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        ok: true,
      });
      expect(writes.at(-1)).toMatchObject({ target: { kind: "document", key: own } });
      expect(head.targets.map((target) => target.request)).toEqual([
        { kind: "document", key: user },
      ]);
      expect(writes[0]).toMatchObject({
        basis: null,
        target: { kind: "document", key: other },
      });
    } finally {
      for (const client of clients) await client.close();
      await door.close();
      retireContext(peaToken);
      bindControl({ heads: null, acquired: () => null, acquiredSession: () => null });
      backend.closeAllConnections();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
    }
  },
  15_000,
);

test("a cached catalog still reads the open documents fresh: a closed one is gone on the next read", async () => {
  fakeRuntimeHost("http://127.0.0.1:19");
  const key = fixtureDocumentKey("project:unsaved:cache");
  let open = [
    { openId: "o1", key, title: "A.rvt", address: null, isFamilyDocument: false, isActive: true },
  ];
  let opsReads = 0;
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/ops") {
      opsReads += 1;
      return Response.json({ operations: ops });
    }
    return Response.json({ sessions: [{ sessionId: "b1", connected: true, openDocuments: open }] });
  });
  const source = createCapabilityCatalogSource({
    machine: async () => machineFixture([{ session: "b1", documents: open }]),
    hostBaseUrl: "http://127.0.0.1:19",
    registrations: [],
  });
  expect(documentRows(await source.read()).map((row) => row.key)).toEqual([key]);
  open = [];
  const again = await source.read();
  expect(documentRows(again)).toEqual([]);
  expect(opsReads).toBe(1);
});

type ExecutableTool = { execute?: (input: never, context: never) => Promise<unknown> };
type Head = ThreadHead & { thread: string };
const turn: Head = {
  thread: "t1",
  targets: [
    {
      request: { kind: "document", key: fixtureDocumentKey(address("C:\\Models\\A.rvt")) },
      admission: null,
    },
  ],
  revision: 4,
};
/** A harness child's call: its context names the thread, and the host answers `/pe/scope/self`. */
async function withHead<T>(head: Head, body: () => Promise<T>): Promise<T> {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.pathname === "/pe/scope/self"
      ? Response.json({ ...emptyThreadHead, ...head })
      : inner(input as string, init);
  }) as typeof fetch;
  const context = process.env.PE_CONTEXT;
  process.env.PE_CONTEXT = `context-${head.thread}`;
  try {
    return await body();
  } finally {
    globalThis.fetch = inner;
    if (context === undefined) delete process.env.PE_CONTEXT;
    else process.env.PE_CONTEXT = context;
  }
}
const run = (tool: ExecutableTool, input: unknown, head = turn) =>
  withHead(head, () => tool.execute!(input as never, { agent: { toolCallId: "call-1" } } as never));

test.each([false, true])(
  "C2: Page reads preserve file declarations and pass the cursor, unopened=%s",
  async (unopened) => {
    fakeRuntimeHost("http://127.0.0.1:19999");
    const key = "page:@pages/todo";
    const state = unopened
      ? {
          seq: 0,
          text: null,
          textSeq: null,
          agent: { verdict: "passed and explanation" },
          events: [],
        }
      : {
          seq: 10,
          text: "nine",
          textSeq: 9,
          agent: { note: "text" },
          events: [{ seq: 10 }],
        };
    const target = { page: key, resolution: { kind: "unbound" } };
    const cursors: (string | null)[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/pe/capabilities") {
        const listed = catalog();
        listed.capabilities.push({
          key,
          kind: "page",
          title: "Todo",
          description: "",
          needs: "nothing",
          effect: "query",
          mutates: false,
          source: "pages",
          rank: 0,
          input: {},
          principal: ["human", "pea"],
          package: { id: "pages", path: "todo/index.html", sha256: "a".repeat(64) },
          projection: { openUrl: "/pages/todo/" },
        });
        return Response.json(listed);
      }
      if (url.pathname === "/pages/todo/state") {
        cursors.push(url.searchParams.get("after"));
        return Response.json(state);
      }
      if (url.pathname === "/pages/todo/target") return Response.json(target);
      throw Error(`unexpected ${url}`);
    });
    expect(await run(peRead, { key, timeoutSeconds: 5 })).toMatchObject({
      ok: true,
      result: { ...state, target },
    });
    expect(await run(peRead, { key, input: { after: 9 }, timeoutSeconds: 5 })).toMatchObject({
      ok: true,
      result: { ...state, target },
    });
    expect(cursors).toEqual([null, "9"]);
  },
);

test("pe_read route graphs read the real host door before releasing their publication", async () => {
  const f = await readDoor();
  fakeRuntimeHost("http://127.0.0.1:19999");
  const requests: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === "/pe/capabilities") return Response.json(catalog());
    if (new URL(request.url).pathname === "/pe/reads/value")
      requests.push(await request.clone().json());
    return f.request(request);
  });
  try {
    for (const route of ["fans", "duct-systems"]) {
      const result = await run(peRead, { key: `route:${route}`, timeoutSeconds: 5 });
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
      expect(result).toMatchObject({
        result: {
          key: route,
          verbs: { losses: { input: z.toJSONSchema(commands["sheet.apply"].input) } },
        },
      });
    }
    for (const route of ["fans", "duct-systems"]) {
      const calls = requests.filter((request) => request.read === `route:${route}`);
      expect(calls).toHaveLength(2);
      expect(calls[0]!.release).not.toBe(true);
      expect(calls[1]).toEqual({ ...calls[0], release: true });
    }
  } finally {
    await f.close();
  }
});

test("Pea discovers the sheet plan, decodes any route's handle, and previews a complete fan", async () => {
  fakeRuntimeHost("http://127.0.0.1:19999");
  const closed = closedFan(100),
    tables = recordedTables();
  const f = await workFixture(
    "real",
    (_key, input) => closedFan(100, { requiredEsp: input.slots?.requiredEsp }),
    null,
    { native: (key) => (key === "ducts.tables" ? tables : undefined) },
  );
  // Pea acts inside its turn's open run (ADR 0038): every Pea command needs one.
  const peaRun = { thread: "t1", turn: "discover" };
  f.runs.register(peaRun);
  try {
    const staged = await f.saved.apply(
      { ...f.key, route: "fans" },
      "fans",
      { kind: "human", via: "local" },
      [
        {
          path: ["writeIntent", "edit"],
          value: { value: { walk: { unitId: 100, portIndex: 0 } } },
        },
        { path: ["flows", "UniqueId:fixture-terminal", "edit"], value: { value: 200 } },
        {
          path: ["flows", elementSubject(closed.nodes.find((node) => node.id === 3)!), "edit"],
          value: { value: 250 },
        },
      ],
      0,
    );
    expect(staged.ok).toBe(true);
    expect((await f.saved.view({ ...f.key, route: "fans" }, "fans"))!.doc).toMatchObject({
      flows: {
        [elementSubject(closed.nodes.find((node) => node.id === 3)!)]: {
          edit: { value: 250, by: "human" },
        },
      },
    });
    const fans = (await f.saved.view({ ...f.key, route: "fans" }, "fans"))!.handle;
    const work = (await f.saved.view(f.key, "duct-systems"))!.handle;
    const source = catalog();
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      paths.push(path);
      if (path === "/pe/capabilities") return Response.json(source);
      if (path === "/ops") return Response.json({ operations: [] });
      return path.startsWith("/pe/")
        ? f.api.fetch(request)
        : f.request(request, {
            kind: "pea",
            context: "context-t1",
            thread: "t1",
            run: peaRun,
            root: peaRun,
          });
    });
    const head: Head = {
      thread: "t1",
      revision: 1,
      targets: [{ request: { kind: "document", key: f.target.key }, admission: null }],
    };
    const discovery = (await run(peFind, { query: "sheet.plan", limit: 8 }, head)) as {
      matches: Array<{ key: string; description: string; input: unknown }>;
    };
    const row = discovery.matches.find((row) => row.key === "op:sheet.plan")!;
    // Slice 7: the sheet pair is every route's door; the handle names the route, so a Fans handle decodes too.
    expect(row.description).toContain("Work handle");
    expect(commands["sheet.plan"].input.safeParse({ work: fans }).success).toBe(true);
    expect(commands["sheet.plan"].input.safeParse({ work }).success).toBe(true);
    const preview = await run(
      peDo,
      { key: row.key, documentKey: f.target.key, input: { work: fans }, timeoutSeconds: 5 },
      head,
    );
    expect(preview, JSON.stringify(preview)).toMatchObject({
      ok: true,
      result: { state: "succeeded", result: { previewOnly: true } },
    });
    expect(f.dispatched.some((row) => row.key === "ducts.apply.plan")).toBe(true);
    expect(f.dispatched.some((row) => row.key === "ducts.apply")).toBe(false);
  } finally {
    await f.close();
  }
});

test("a turn reads and writes route Work under the key it supplies (E2E-J1)", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  const projectA = "C:\\Models\\projectA.rvt";
  const routeCalls: URL[] = [];
  const historyBodies: unknown[] = [];
  const timelineReads: { read?: string; args?: unknown; release?: boolean }[] = [];
  const familiesWork = {
    binding: "document",
    route: "families",
    target: fixtureDocumentKey(projectA),
  };
  const step = { work: familiesWork, revision: 3, label: "Edit intent" };
  let revision = 2;
  let documentOpen = true;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (typeof init?.body === "string" && JSON.parse(init.body).key === "bridge.sessions.list")
      return Response.json({
        sessions: [
          {
            sessionId: "b1",
            connected: true,
            openDocuments: documentOpen
              ? [
                  {
                    openId: "project-a",
                    key: familiesWork.target,
                    address: projectA,
                    isFamilyDocument: false,
                  },
                ]
              : [],
          },
        ],
      });
    if (url.pathname === "/pe/capabilities") return Response.json(catalog());
    // The host Timeline's read: the step it offers Pea for the Works the tool names.
    if (url.pathname === "/pe/reads/value") {
      const body = JSON.parse(String(init?.body));
      if (body.release) return Response.json({ value: null, state: "superseded" });
      if (body.read.startsWith("route:"))
        return Response.json({
          value: { data: projectRouteRead(routeRegistry[body.read.slice(6)]!.host) },
        });
      timelineReads.push(body);
      return Response.json({
        value: { data: { rows: [], undo: step, redo: null, refusal: { undo: null, redo: null } } },
      });
    }
    if (!url.pathname.includes("/route-state/")) throw Error(`unexpected ${url.pathname}`);
    routeCalls.push(url);
    if (url.pathname.endsWith("/history")) historyBodies.push(JSON.parse(String(init?.body)));
    if (url.pathname.endsWith("/apply")) revision++;
    return url.searchParams.get("target") === projectA
      ? Response.json({
          route: "families",
          revision,
          handle: { key: familiesWork, revision },
          doc: {},
          ok: true,
        })
      : Response.json({ error: "unknown route 'families'" }, { status: 404 });
  });
  const open: Head = {
    ...turn,
    targets: [
      {
        request: {
          kind: "document",
          key: familiesWork.target,
        },
        admission: null,
      },
    ],
  };
  try {
    const readArgs = {
      key: "route:families",
      documentKey: familiesWork.target,
      timeoutSeconds: 30,
    };
    const read = (await run(peRead, readArgs, open)) as {
      ok: boolean;
      target: unknown;
      result: { revision: number };
    };
    expect(read).toMatchObject({ ok: true, result: { revision: 2 } });
    expect(read.target).toEqual({
      session: "b1",
      documentKey: familiesWork.target,
    });
    const proposed = (await run(
      peDo,
      {
        key: "route:families.edit",
        documentKey: familiesWork.target,
        input: { patches: [{ path: ["intent"], value: "x" }] },
        expectedRevision: 2,
        timeoutSeconds: 30,
      },
      open,
    )) as { ok: boolean };
    expect(proposed.ok).toBe(true);
    expect(routeCalls.map((url) => url.searchParams.get("target"))).toEqual([projectA, projectA]);
    // Pea's undo is the Timeline's step door on the same Work key (ADR 0042), never a null edit:
    // it reads the step the host offers Pea and sends that step back.
    const undone = (await run(
      peDo,
      {
        key: "route:families.history",
        documentKey: familiesWork.target,
        input: { direction: "undo" },
        expectedRevision: 3,
        timeoutSeconds: 30,
      },
      open,
    )) as { ok: boolean };
    expect(undone.ok).toBe(true);
    expect(routeCalls.at(-1)!.pathname).toBe("/pe/route-state/families/history");
    expect(routeCalls.at(-1)!.searchParams.get("target")).toBe(projectA);
    expect(historyBodies).toEqual([{ direction: "undo", works: [familiesWork], expected: step }]);
    expect(timelineReads.find((read) => !read.release)).toMatchObject({
      read: "work.timeline",
      args: { works: [familiesWork] },
    });
    documentOpen = false;
    expect(await run(peRead, readArgs, open)).toMatchObject({
      ok: false,
      content: expect.stringContaining("document-closed"),
    });
    expect(routeCalls.at(-1)?.searchParams.get("target")).toBe(familiesWork.target);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("W0-1: a Pea undo on /fans steps the Ducts edit the fans read used", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  const project = "C:\\Models\\projectA.rvt";
  const ref = fixtureDocumentKey(project);
  const fansWork = { binding: "document", route: "fans", target: fixtureDocumentKey(project) };
  const ductSystemsWork = { ...fansWork, route: "duct-systems" };
  const step = { work: ductSystemsWork, revision: 7, label: "Ducts supply velocity 925" };
  const reads: { read: string; args: { works?: { route: string }[] } }[] = [];
  const historyBodies: unknown[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (body?.key === "bridge.sessions.list")
      return Response.json({
        sessions: [
          {
            sessionId: "b1",
            connected: true,
            openDocuments: [
              {
                openId: "project-a",
                key: fansWork.target,
                address: project,
                isFamilyDocument: false,
              },
            ],
          },
        ],
      });
    if (url.pathname === "/pe/capabilities")
      return Response.json(catalog([routeRegistry.fans!.host.workState as never]));
    if (url.pathname === "/pe/reads/value") {
      if (body.release) return Response.json({ value: null, state: "superseded" });
      if (body.read.startsWith("route:"))
        return Response.json({ value: { data: projectRouteRead(routeRegistry.fans!.host) } });
      reads.push(body);
      // The roster's publication names the Works its evaluation reached: Fans and Ducts.
      if (body.read === "fans.roster")
        return Response.json({ value: { data: { rows: [] }, works: [fansWork, ductSystemsWork] } });
      // The host Timeline stand-in: Pea's last step is a Ducts edit, offered only to a Place that names Ducts.
      const member = body.args.works.some((key: { route: string }) => key.route === "duct-systems");
      return Response.json({
        value: {
          data: {
            rows: [],
            undo: member ? step : null,
            redo: null,
            refusal: { undo: null, redo: null },
          },
        },
      });
    }
    if (!url.pathname.includes("/route-state/fans")) throw Error(`unexpected ${url.pathname}`);
    if (url.pathname.endsWith("/history")) historyBodies.push(body);
    return Response.json({
      route: "fans",
      revision: 4,
      handle: { key: fansWork, revision: 4 },
      doc: {},
      ok: true,
    });
  });
  try {
    const undone = await run(
      peDo,
      {
        key: "route:fans.history",
        documentKey: fansWork.target,
        input: { direction: "undo" },
        expectedRevision: 4,
        timeoutSeconds: 30,
      },
      {
        ...turn,
        targets: [{ request: { kind: "document", key: fansWork.target }, admission: null }],
      },
    );
    expect(undone, JSON.stringify(undone)).toMatchObject({ ok: true });
    expect(reads[0]).toMatchObject({ read: "fans.roster", args: { target: ref } });
    // The owner once, then the read Work; never the findings Work, which the host adds.
    expect(historyBodies).toEqual([
      { direction: "undo", works: [fansWork, ductSystemsWork], expected: step },
    ]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("pe_do and pe_read route Work use the same SDK document key", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  const projectA = "C:\\Models\\projectA.rvt";
  const familiesWork = {
    binding: "document",
    route: "families",
    target: fixtureDocumentKey(projectA),
  };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/ops") return Response.json({ operations: [] });
    if (typeof init?.body === "string" && JSON.parse(init.body).key === "bridge.sessions.list")
      return Response.json({
        sessions: [
          {
            sessionId: "b1",
            sdkSessionId: "acc-x",
            connected: true,
            openDocuments: [
              {
                openId: "project-a",
                key: familiesWork.target,
                address: projectA,
                isFamilyDocument: false,
              },
            ],
          },
        ],
      });
    if (url.pathname === "/pe/capabilities") return Response.json(catalog());
    if (url.pathname === "/pe/reads/value") {
      const body = JSON.parse(String(init?.body));
      return body.release
        ? Response.json({ value: null, state: "superseded" })
        : Response.json({
            value: { data: projectRouteRead(routeRegistry[body.read.slice(6)]!.host) },
          });
    }
    if (!url.pathname.includes("/route-state/")) throw Error(`unexpected ${url.pathname}`);
    return Response.json({
      route: "families",
      revision: 2,
      handle: { key: familiesWork, revision: 2 },
      doc: {},
      ok: true,
    });
  });
  const target = {
    kind: "document",
    key: familiesWork.target,
  };
  try {
    const read = (await run(
      peRead,
      { key: "route:families", target, timeoutSeconds: 30 },
      turn,
    )) as { ok: boolean };
    expect(read.ok).toBe(true);
    const edit = (await run(
      peDo,
      {
        key: "route:families.edit",
        target,
        expectedRevision: 2,
        timeoutSeconds: 30,
        input: { patches: [{ path: ["intent"], value: "x" }] },
      },
      turn,
    )) as { ok?: boolean; content?: string };
    expect(edit.content ?? "").not.toContain("no longer open");
    expect(edit.ok).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("a linked catalog route dispatches through its declared transport whatever its presentation kind", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  const listed = catalog();
  // Presentation kind is display only: a catalog route labelled as an op still runs as its route (before S1, kind "op" threw in dispatch).
  listed.capabilities = listed.capabilities.map((row) =>
    row.key === "route:reads.value" ? { ...row, kind: "op" } : row,
  );
  const called: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/pe/capabilities") return Response.json(listed);
    called.push(`${init?.method ?? "GET"} ${url.pathname}`);
    return Response.json({ rows: [] });
  });
  const done = (await run(peDo, {
    key: "route:reads.value",
    input: {
      read: "fans.roster",
      args: { target: { session: "b1", openId: "A" } },
      subscription: "presentation-kind",
      generation: 0,
    },
    timeoutSeconds: 30,
  })) as {
    ok: boolean;
    result: unknown;
  };
  expect(done).toMatchObject({ ok: true, result: { rows: [] } });
  expect(called).toHaveLength(1);
  expect(called[0]).toMatch(/reads\/value/);
});

test("ADR 0021: a thread with several targets still requires a key on each call", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  const dispatched: (string | null)[] = [];
  const work: URL[] = [];
  const workWrites: unknown[] = [];
  let connected = true;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/pe/capabilities") return Response.json(catalog());
    if (url.pathname === "/ops") return Response.json({ operations: [] });
    if (url.pathname.includes("/route-state/")) {
      if (url.searchParams.get("target") === fixtureDocumentKey("C:/Models/closed.rvt"))
        return Response.json({ error: "Work has not been started" }, { status: 404 });
      work.push(url);
      if (typeof init?.body === "string") workWrites.push(JSON.parse(init.body));
      return Response.json({ ok: true, revision: 3, doc: {} });
    }
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    if (url.pathname === "/pe/reads/value" && body.read?.startsWith("route:"))
      return Response.json({
        value: { data: projectRouteRead(routeRegistry[body.read.slice(6)]!.host) },
      });
    if (body.key === "bridge.sessions.list")
      return Response.json({
        sessions: [
          {
            sessionId: "b1",
            connected,
            openDocuments: [
              {
                openId: "a",
                key: fixtureDocumentKey("C:/Models/a.rvt"),
                fence: fixtureFence({ openId: "a" }),
                address: "C:\\Models\\A.rvt",
                isFamilyDocument: false,
              },
              {
                openId: "b",
                key: fixtureDocumentKey("C:/Models/b.rvt"),
                fence: fixtureFence({ openId: "b" }),
                address: "C:\\Models\\B.rvt",
                isFamilyDocument: false,
              },
              {
                openId: "outside",
                key: fixtureDocumentKey("C:/Models/outside.rvt"),
                fence: fixtureFence({ openId: "outside" }),
                address: "C:\\Models\\Other.rvt",
                isFamilyDocument: false,
              },
            ],
          },
        ],
      });
    dispatched.push(decodeURIComponent(new Headers(init?.headers).get("x-pe-document-key") ?? ""));
    return Response.json({ done: true });
  });
  const head: Head = {
    thread: "t1",
    revision: 2,
    targets: ["a", "b"].map((name) => ({
      request: { kind: "document" as const, key: fixtureDocumentKey(`C:/Models/${name}.rvt`) },
      admission: null,
    })),
  };
  try {
    const key = "op:revit.catalog.loaded-families";
    expect(await run(peRead, { key, timeoutSeconds: 30 }, head)).toMatchObject({
      ok: false,
      content: expect.stringContaining("missing"),
    });
    expect(
      await run(
        peRead,
        {
          key,
          timeoutSeconds: 30,
          target: { kind: "document", key: fixtureDocumentKey("C:/Models/b.rvt") },
        },
        head,
      ),
    ).toMatchObject({ ok: true, revision: 2 });
    expect(dispatched).toEqual([fixtureDocumentKey("C:/Models/b.rvt")]);
    const route = { key: "route:families", timeoutSeconds: 30 };
    expect(await run(peRead, route, head)).toMatchObject({
      ok: false,
      content: expect.stringContaining("missing"),
    });
    const target = { kind: "document", key: fixtureDocumentKey("C:/Models/b.rvt") };
    expect(await run(peRead, { ...route, target }, head)).toMatchObject({
      ok: true,
      target: { session: "b1", documentKey: fixtureDocumentKey("C:/Models/b.rvt") },
    });
    expect(
      await run(
        peDo,
        {
          ...route,
          key: "route:families.edit",
          target,
          expectedRevision: 3,
          input: { patches: [{ path: ["scope", "suggestion"], value: {} }] },
        },
        head,
      ),
    ).toMatchObject({ ok: true, revision: 2 });
    expect(
      await run(
        peDo,
        {
          ...route,
          key: "route:families.edit",
          expectedRevision: 3,
          target: {
            kind: "document",
            key: fixtureDocumentKey("C:/Models/outside.rvt"),
          },
        },
        head,
      ),
    ).toMatchObject({ ok: true });
    for (const name of ["closed"]) {
      expect(
        await run(
          peDo,
          {
            ...route,
            key: "route:families.edit",
            expectedRevision: 3,
            target: { kind: "document", key: fixtureDocumentKey(`C:/Models/${name}.rvt`) },
          },
          head,
        ),
      ).toMatchObject({ ok: false });
    }
    expect(await run(peRead, { ...route, target: { id: "sdk" } }, head)).toMatchObject({
      ok: false,
    });
    expect(work.map((url) => url.searchParams.get("target"))).toEqual([
      target.key,
      target.key,
      fixtureDocumentKey("C:/Models/outside.rvt"),
    ]);
    expect(work.every((url) => !url.searchParams.has("open"))).toBe(true);
    expect(workWrites).toMatchObject([{ expectedRevision: 3 }, { expectedRevision: 3 }]);
    expect(head.targets.map((entry) => entry.request)).toEqual(
      ["a", "b"].map((name) => ({
        kind: "document",
        key: fixtureDocumentKey(`C:/Models/${name}.rvt`),
      })),
    );
    const lastWork = work.at(-1);
    connected = false;
    expect(await run(peRead, { ...route, target }, head)).toMatchObject({
      ok: false,
      content: expect.stringContaining("document-closed"),
    });
    expect(work.at(-1)).toBe(lastWork);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("explicit keys follow reopening; host and session reads need no document", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  let openId = "a";
  const project = fixtureDocumentKey("project:file:c:/models/a.rvt");
  const family = fixtureDocumentKey("family:file:c:/models/f.rfa");
  const dispatches: Array<{ key: string; session: string | null; document: string | null }> = [];
  const source = catalog();
  source.capabilities.push(
    ...buildCapabilities({
      ops: [
        {
          subject: "None",
          touches: "Metadata",
          effect: "Read",
          cardinality: "One",
          costTier: "Cheap" as const,
          key: "host.status",
          needs: "nothing",
          intent: "Read",
        },
        {
          subject: "None",
          touches: "Metadata",
          effect: "Read",
          cardinality: "One",
          costTier: "Cheap" as const,
          key: "family.look",
          needs: "family-document",
          intent: "Read",
        },
        {
          subject: "None",
          touches: "Metadata",
          effect: "Read",
          cardinality: "One",
          costTier: "Cheap" as const,
          key: "revit.context.document-session",
          needs: "nothing",
          intent: "Read",
        },
      ],
      routes: [],
      packages: [],
      skills: [],
    }),
  );
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/pe/capabilities") return Response.json(source);
    if (url.pathname === "/ops") return Response.json({ operations: [] });
    expect(url.pathname).toBe("/call");
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    if (body.key === "bridge.sessions.list")
      return Response.json({
        sessions: [
          {
            sessionId: "b1",
            sdkSessionId: "dev",
            connected: true,
            openDocuments: [
              {
                openId,
                key: project,
                fence: fixtureFence({ openId }),
                address: "C:\\Models\\A.rvt",
                isFamilyDocument: false,
              },
              {
                openId: "family",
                key: family,
                fence: fixtureFence({ openId: "family" }),
                address: "C:\\Models\\F.rfa",
                isFamilyDocument: true,
              },
            ],
          },
          { sessionId: "idle", connected: true, openDocuments: [] },
        ],
      });
    const headers = new Headers(init?.headers);
    dispatches.push({
      key: body.key,
      session: headers.get("x-pe-bridge-session-id"),
      document: headers.get("x-pe-document-key"),
    });
    return Response.json({ done: true });
  });
  try {
    const head: Head = {
      thread: "t1",
      targets: [
        {
          request: { kind: "document", key: project },
          admission: null,
        },
      ],
      revision: 4,
    };
    const call = (input: unknown) => run(peRead, input, head);
    expect(
      await call({ key: "op:revit.catalog.loaded-families", timeoutSeconds: 30 }),
    ).toMatchObject({ ok: false, content: expect.stringContaining("missing") });
    expect(
      await call({
        key: "op:family.look",
        timeoutSeconds: 30,
        target: { kind: "document", key: family },
      }),
    ).toMatchObject({ ok: true, revision: 4 });
    expect(
      await call({
        key: "op:revit.catalog.loaded-families",
        documentKey: project,
        timeoutSeconds: 30,
      }),
    ).toMatchObject({ ok: true, revision: 4 });
    openId = "a2";
    expect(
      await call({
        key: "op:revit.catalog.loaded-families",
        documentKey: project,
        timeoutSeconds: 30,
      }),
    ).toMatchObject({ ok: true, revision: 4 });
    expect(
      await call({
        key: "op:family.look",
        timeoutSeconds: 30,
        target: { kind: "document", key: project },
      }),
    ).toMatchObject({ ok: false, content: expect.stringContaining("wrong-document-kind") });
    expect(
      await peRead.execute!({ key: "op:host.status", timeoutSeconds: 30 } as never, {} as never),
    ).toMatchObject({ ok: true });
    expect(
      await peRead.execute!(
        {
          key: "op:revit.context.document-session",
          target: { id: "idle" },
          timeoutSeconds: 30,
        } as never,
        {} as never,
      ),
    ).toMatchObject({ ok: true });
    expect(dispatches.map(({ session, document }) => [session, document])).toEqual([
      [null, encodeURIComponent(family)],
      [null, encodeURIComponent(project)],
      [null, encodeURIComponent(project)],
      [null, null],
      [null, null],
    ]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("Pea dispatches roster and sheet through the registered read door without an analysis read", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  const target = fixtureDocumentKey("s1/open-1");
  let fail = false;
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(url instanceof Request ? url.url : String(url)).pathname;
    if (path === "/pe/capabilities") return Response.json(catalog());
    const request = JSON.parse(init?.body as string);
    if (path === "/pe/reads/value" && request.read === "fans.roster") {
      expect(request).toEqual({
        read: "fans.roster",
        args: { target },
        subscription: "pea-roster",
        generation: 0,
      });
      return Response.json({ target, rows: [] });
    }
    if (path === "/pe/reads/value" && request.read === "fans.calc-detail") {
      expect(request).toMatchObject({
        read: "fans.calc-detail",
        subscription: "pea-sheet",
        generation: 0,
        args: {
          target,
          mode: "fan",
          unitId: 14577391,
          portIndex: 2,
        },
      });
      if (fail) return Response.json({ error: "Stale sheet basis" }, { status: 409 });
      return Response.json({ target, kind: "overview", mode: "fan", basis: "observation" });
    }
    throw Error(`Unexpected guide request ${path}`);
  });
  expect(
    await run(peRead, {
      key: "route:reads.value",
      input: { read: "fans.roster", args: { target }, subscription: "pea-roster", generation: 0 },
      timeoutSeconds: 30,
    }),
  ).toMatchObject({
    ok: true,
    target: { documentKey: target },
    result: { rows: [] },
  });
  const input = {
    read: "fans.calc-detail",
    args: { target, mode: "fan", unitId: 14577391, portIndex: 2 },
    subscription: "pea-sheet",
    generation: 0,
  };
  expect(await run(peRead, { key: "route:reads.value", input, timeoutSeconds: 30 })).toMatchObject({
    ok: true,
    result: { kind: "overview", basis: "observation" },
  });
  fail = true;
  expect(await run(peRead, { key: "route:reads.value", input, timeoutSeconds: 30 })).toMatchObject({
    ok: false,
  });
});

test("route:duct-systems.set-view with no mounted view opens only through an explicit command and ignores an older lease", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  const opens: unknown[] = [];
  const sets: unknown[] = [];
  let mounted = false;
  let visible = true;
  let reads = 0;
  const commandId = "6f1c2a9e-4b7d-4c3e-9a1f-2d8e5b7c0a22";
  const mountEpoch = "6f1c2a9e-4b7d-4c3e-9a1f-2d8e5b7c0a33";
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    if (url.pathname === "/pe/capabilities") return Response.json(catalog());
    if (url.pathname === "/pe/route-view/duct-systems/open") {
      opens.push(JSON.parse(init!.body as string));
      mounted = visible;
      return Response.json({ ok: true, commandId });
    }
    if (url.pathname === "/pe/route-view/duct-systems" && method === "GET")
      return mounted
        ? Response.json({
            instance: "6f1c2a9e-4b7d-4c3e-9a1f-2d8e5b7c0a11",
            revision: 3,
            mountEpoch,
            openCommandId: reads++ ? commandId : "an-older-command",
            route: "duct-systems",
            thread: "t1",
            page: { system: "" },
            facts: { systems: [{ name: "SA 19" }], levels: [] },
          })
        : Response.json(
            { ok: false, error: "no mounted ducts view", instances: [] },
            { status: 409 },
          );
    if (url.pathname === "/pe/route-view/duct-systems/set") {
      sets.push(JSON.parse(init!.body as string));
      return Response.json({ ok: true, context: {} });
    }
    throw Error(`unexpected ${method} ${url.pathname}`);
  });
  const result = await run(peDo, {
    key: "route:duct-systems.set-view",
    input: { system: "sa 19" },
    timeoutSeconds: 30,
  });
  // The host builds the link from the registered identity; MCP carries only thread and target.
  expect(opens).toMatchObject([{ thread: "t1" }]);
  expect(opens[0]).not.toHaveProperty("link");
  expect(reads).toBeGreaterThanOrEqual(2);
  // Transport-only fixture: MCP preserves casing and uses the acquired lease revision.
  // pea-casing.test.tsx drives name resolution through the actual mounted typed owner and its ack.
  expect(sets).toMatchObject([
    {
      thread: "t1",
      instance: "6f1c2a9e-4b7d-4c3e-9a1f-2d8e5b7c0a11",
      revision: 3,
      mountEpoch,
      patch: { system: "sa 19" },
    },
  ]);
  expect(result).toMatchObject({ ok: true });

  sets.length = 0;
  expect(
    await run(peDo, {
      key: "route:duct-systems.set-view",
      timeoutSeconds: 30,
      input: {
        instance: "6f1c2a9e-4b7d-4c3e-9a1f-2d8e5b7c0a11",
        mountEpoch,
        revision: 1,
        system: "SA 19",
      },
    }),
  ).toMatchObject({ ok: true });
  expect(sets).toMatchObject([{ revision: 1 }]); // The host fences the caller's revision, never a refreshed one.
  sets.length = 0;
  expect(
    await run(peDo, {
      key: "route:duct-systems.set-view",
      timeoutSeconds: 30,
      input: { revision: 1, system: "SA 19" },
    }),
  ).toMatchObject({
    ok: false,
    content: expect.stringContaining("instance, mountEpoch, and revision"),
  });
  expect(sets).toEqual([]);

  // An open on a face carries it to the host and sets nothing; the opened view is the answer.
  opens.length = 0;
  reads = 0;
  expect(
    await run(peDo, {
      key: "route:duct-systems.set-view",
      timeoutSeconds: 30,
      input: { facing: "tutorial" },
    }),
  ).toMatchObject({ ok: true, result: { route: "duct-systems", revision: 3 } });
  expect(opens).toMatchObject([{ thread: "t1", facing: "tutorial" }]);
  expect(sets).toEqual([]);
  expect(
    await run(peDo, {
      key: "route:duct-systems.set-view",
      timeoutSeconds: 30,
      input: {
        instance: "6f1c2a9e-4b7d-4c3e-9a1f-2d8e5b7c0a11",
        mountEpoch,
        revision: 3,
        facing: "tutorial",
      },
    }),
  ).toMatchObject({ ok: false });
  expect(sets).toEqual([]);

  // No browser acquired this explicit command: an old or absent lease cannot claim success.
  opens.length = 0;
  sets.length = 0;
  mounted = false;
  visible = false;
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    const pending = run(peDo, {
      key: "route:duct-systems.set-view",
      input: { system: "SA 19" },
      timeoutSeconds: 30,
    });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({
      result: { mounted: false, outcome: "unmounted", applied: false },
    });
  } finally {
    vi.useRealTimers();
  }
  expect(opens).toHaveLength(1);
  expect(sets).toEqual([]);
});

test("person-only admin routes expose no Page fields in builtin or admitted capability discovery", () => {
  for (const admitted of [
    [],
    ["bind", "ops"].map((key) => ({ key, name: key, address: `/${key}`, fields: {} })),
  ]) {
    const rows = buildCapabilities({
      ops: [],
      routes: [],
      packages: [],
      skills: [],
      admittedRoutes: () =>
        admitted.map((graph) => {
          const data = graph;
          return { key: data.key, title: data.name, address: data.address, fields: data.fields };
        }),
    });
    for (const key of ["bind", "ops"]) {
      expect(rows.filter((row) => row.key.startsWith(`route:${key}.`))).toEqual([]);
    }
    expect(rows.some((row) => row.key === "route:duct-systems.set-view")).toBe(true);
  }
});

test("an admitted route's view rows project keys from its agent policy, never the legacy codec", () => {
  const admitted = {
    fan: { role: "subject", agent: "set" },
    viewport: { role: "pose", agent: "read" },
    notes: { role: "pose", agent: "none" },
  } as never;
  const rows = buildCapabilities({
    ops: [],
    routes: [],
    packages: [],
    skills: [],
    admittedRoutes: () => [{ key: "fans", title: "Fans", address: "/fans", fields: admitted }],
  });
  const view = rows.find((row) => row.key === "route:fans.view")!;
  expect(view.description).toContain("its keys (fan, viewport; settable: fan)");
  const set = rows.find((row) => row.key === "route:fans.set-view")!;
  expect(set.input).toMatchObject({
    anyOf: [{ properties: { fan: { type: "string", description: "Encoded page field" } } }, {}],
  });
  expect(JSON.stringify(set.input)).not.toContain('"viewport"');
  // A legacy route keeps its own lease projection.
  expect(rows.find((row) => row.key === "route:duct-systems.view")!.description).not.toContain(
    "settable: fan)",
  );
});

test("every document capability in the assembled catalog refuses an omitted key", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  const routes = Object.values(routeRegistry).flatMap(({ host }) =>
    host.workState ? [host.workState] : [],
  );
  const listed = {
    ...catalog(),
    capabilities: buildCapabilities({
      ops: hostOpCatalog,
      routes,
      packages,
      skills: admittedSkills,
    }),
  };
  const reached: string[] = [];
  vi.stubGlobal("fetch", async (input: URL | Request | string, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/pe/capabilities") return Response.json(listed);
    if (url.pathname === "/ops") return Response.json({ operations: hostOpCatalog });
    if (url.pathname === "/actions" && init?.method !== "POST") return Response.json([]);
    reached.push(url.pathname);
    return Response.json({ error: "Unexpected execution" }, { status: 500 });
  });
  const head: Head = {
    ...turn,
    targets: [{ request: { kind: "document", key: fixtureDocumentKey("sole") }, admission: null }],
  };
  const documentRows = listed.capabilities.filter(
    ({ needs, principal }) =>
      needs !== "nothing" && needs !== "session" && principal.includes("pea"),
  );
  for (const row of listed.capabilities.filter(
    (row) => row.kind === "route-doc" && row.source === "route registry",
  ))
    expect(row.needs, row.key).toBe(row.key.startsWith("route:pods") ? "nothing" : "document");
  expect(documentRows.map(({ key }) => key)).toEqual(
    expect.arrayContaining([
      "op:revit.catalog.loaded-families",
      "op:scripting.execute",
      "route:families",
      "route:families.edit",
      "script:@sheets/src/Rename.cs",
    ]),
  );
  for (const row of documentRows)
    expect(
      await run(row.mutates ? peDo : peRead, { key: row.key, timeoutSeconds: 30 }, head),
      row.key,
    ).toMatchObject({
      ok: false,
      content: expect.stringContaining(
        row.key === "op:family.temporary.acquire" ? "no turn-owned release" : "missing",
      ),
    });
  expect(reached).toEqual([]);
});
