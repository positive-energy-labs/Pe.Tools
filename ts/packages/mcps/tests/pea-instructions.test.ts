import { fixtureDocumentKey } from "../../agent-contracts/tests/document-fixture.ts";
import { machineFixture } from "../../agent-contracts/tests/machine-fixture.ts";
import { expect, test, vi } from "vite-plus/test";
import { createHash } from "node:crypto";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { emptyThreadHead, type CaptureDisclosure, type ThreadHead } from "@pe/agent-contracts";
import { checkoutRootFrom } from "@pe/host-contracts/service-identity";
import { createPeaMcpServer } from "../src/server.ts";
import { fakeRuntimeHost } from "./runtime-host-fixture.ts";
import { defaultReadImageMaxBytes } from "../src/shared/read-image.ts";

test("one MCP connection discovers session and target changes without startup context", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  // A harness child: the host minted its context at spawn, so its own scope answers.
  vi.stubEnv("PE_CONTEXT", "test-context");
  let head: ThreadHead = emptyThreadHead;
  let machine = machineFixture();
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/pe/scope/self") return Response.json({ thread: "t1", ...head });
    if (url.pathname === "/pe/capabilities")
      return Response.json({
        at: new Date().toISOString(),
        machine,
        sources: { catalog: "ok" },
        diagnostics: [],
        capabilities: [],
      });
    throw new Error(`unexpected ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetch);
  const server = await createPeaMcpServer({ hostBaseUrl: "http://127.0.0.1:9" });
  const client = new Client({ name: "discovery-fixture", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    expect(fetch).not.toHaveBeenCalled();
    const discover = async () => {
      const result = await client.callTool({ name: "pe_find", arguments: {} });
      expect(result.isError).not.toBe(true);
      const content = result.content as Array<{ text: string }>;
      return JSON.parse(content[0]!.text);
    };
    const first = await discover();
    expect(first).toMatchObject({
      target: null,
      revision: 0,
      machine,
      source: { dirty: expect.any(Boolean) },
    });
    expect(first.source.root).toBe(checkoutRootFrom(import.meta.dirname));
    expect(first.source.sha).toMatch(/^[0-9a-f]{40}$/);
    machine = machineFixture([{ session: "s1", documents: null }]);
    expect(await discover()).toMatchObject({ target: null, machine });
    for (const [index, openId] of ["a", "b"].entries()) {
      head = {
        targets: [
          {
            request: { kind: "document", key: fixtureDocumentKey({ session: "s1", openId }) },
            admission: null,
          },
        ],
        revision: index + 1,
      };
      expect(await discover()).toMatchObject({
        target: head.targets[0]!.request,
        targets: [head.targets[0]!.request],
        revision: head.revision,
        defaultDocument: fixtureDocumentKey({ session: "s1", openId }),
        machine,
      });
    }
    machine = machineFixture();
    expect(await discover()).toMatchObject({ target: head.targets[0]!.request, machine });
  } finally {
    await client.close();
    await server.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("capture_view refuses a missing target and sends a document key to native reads", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  // A harness child: the host minted its context at spawn, so its own scope answers.
  vi.stubEnv("PE_CONTEXT", "test-context");
  let head: ThreadHead = emptyThreadHead;
  const paths: string[] = [];
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const capturePath = `/captures/${createHash("sha256").update(image).digest("hex")}.png`;
  let returnedCapturePath = capturePath;
  let reportedSize = image.length;
  let refused = false;
  let imageResponse = () => new Response(image, { headers: { "content-type": "image/png" } });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    paths.push(url.pathname);
    if (url.pathname === "/pe/scope/self") return Response.json({ thread: "capture", ...head });
    if (url.pathname === "/ops")
      return Response.json({
        operations: [
          {
            subject: "None",
            touches: "Metadata",
            effect: "Read",
            cardinality: "One",
            costTier: "Cheap",
            key: "revit.context.view-image",
            intent: "Read",
            needs: "document",
          },
        ],
      });
    if (url.pathname === capturePath) {
      expect(url.origin).toBe("http://127.0.0.1:9");
      expect(init?.redirect).toBe("error");
      return imageResponse();
    }
    expect(url.pathname).toBe("/call");
    const headers = new Headers(init?.headers);
    expect(headers.get("x-pe-document-key")).toBe(
      encodeURIComponent(
        fixtureDocumentKey({
          session: "selected-session",
          openId: "selected-open",
        }),
      ),
    );
    expect(headers.get("x-pe-open-document-id")).toBeNull();
    expect(headers.get("x-pe-bridge-session-id")).toBeNull();
    expect(headers.has("x-pe-action-actor")).toBe(false);
    expect(JSON.parse(typeof init?.body === "string" ? init.body : "{}").key).toBe(
      "revit.context.view-image",
    );
    return Response.json(
      {
        view: { label: "Selected view" },
        byteSize: reportedSize,
        width: 1500,
        height: 1500,
        refused,
        notDrawn: refused ? [{ elementId: 7, reasons: ["PhaseHidden"] }] : [],
        ...({ lens: { basis: "UserView", viewId: 1 }, hidden: [] } satisfies CaptureDisclosure),
      },
      {
        headers: { "x-pe-capture-id": "capture-1", "x-pe-capture-url": returnedCapturePath },
      },
    );
  });
  const server = await createPeaMcpServer({ hostBaseUrl: "http://127.0.0.1:9" });
  const client = new Client({ name: "capture-fixture", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    {
      head = emptyThreadHead;
      paths.length = 0;
      const result = await client.callTool({ name: "capture_view", arguments: {} });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("requires one exact open document");
      expect(paths).toEqual(["/pe/scope/self"]);
    }
    head = {
      targets: [
        {
          request: {
            kind: "document",
            key: fixtureDocumentKey({ session: "selected-session", openId: "selected-open" }),
          },
          admission: null,
        },
      ],
      revision: head.revision + 1,
    };
    paths.length = 0;
    const captured = await client.callTool({ name: "capture_view", arguments: {} });
    expect(captured.isError, JSON.stringify(captured.content)).not.toBe(true);
    const content = captured.content as Array<{
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }>;
    expect(content.map((part) => part.type)).toEqual(["text", "image"]);
    expect(content[0]?.text).toContain(capturePath);
    expect(content[0]?.text).toContain("capture-1");
    expect(content[0]?.text).not.toContain(image.toString("base64"));
    expect(content[1]?.mimeType).toBe("image/png");
    expect(Buffer.from(content[1]?.data ?? "", "base64").equals(image)).toBe(true);
    expect(paths).toEqual(["/pe/scope/self", "/ops", "/call", capturePath]);
    for (const invalid of ["https://foreign.test/image.png", "/captures/../secret.png"]) {
      returnedCapturePath = invalid;
      paths.length = 0;
      const result = await client.callTool({ name: "capture_view", arguments: {} });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("invalid capture URL");
      expect(paths.every((path) => path === "/pe/scope/self" || path === "/call")).toBe(true);
    }
    returnedCapturePath = capturePath;
    reportedSize = defaultReadImageMaxBytes + 1;
    paths.length = 0;
    const oversized = await client.callTool({ name: "capture_view", arguments: {} });
    expect(oversized.isError).toBe(true);
    expect(JSON.stringify(oversized.content)).toContain("5MB limit");
    expect(paths).not.toContain(capturePath);
    reportedSize = image.length;
    for (const response of [
      () => Response.redirect("https://foreign.test/image.png"),
      () => new Response(image, { headers: { "content-type": "text/html" } }),
      () => new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } }),
    ]) {
      imageResponse = response;
      const result = await client.callTool({ name: "capture_view", arguments: {} });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(capturePath);
      expect((result.content as Array<{ type: string }>).map((part) => part.type)).toEqual([
        "text",
      ]);
    }
    let cancelled = false;
    imageResponse = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(defaultReadImageMaxBytes + 1));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "image/png" } },
      );
    const streamed = await client.callTool({ name: "capture_view", arguments: {} });
    expect(streamed.isError).toBe(true);
    expect(JSON.stringify(streamed.content)).toContain("5MB limit");
    expect(cancelled).toBe(true);
    refused = true;
    paths.length = 0;
    const refusal = await client.callTool({ name: "capture_view", arguments: {} });
    expect(refusal.isError).toBe(true);
    expect(JSON.stringify(refusal.content)).toContain("capture_view refused: 7: PhaseHidden");
    expect(paths).not.toContain(capturePath);
  } finally {
    await client.close();
    await server.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("discovery never transports per-element holdings to an MCP client", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  const machine = machineFixture([{ session: "s1", documents: null }]);
  Object.assign(machine.revit.sessions![0]!, {
    holdings: [
      {
        openId: "o1",
        title: "Fixture",
        holdings: {
          elements: Array.from({ length: 53139 }, (_, id) => ({
            id,
            category: "fixture",
            name: "HELD_SENTINEL",
            changedSinceSync: null,
            requesters: [],
          })),
          empty: false,
          savedNotSynced: null,
          unsaved: false,
          worksets: [],
          workshared: true,
        },
      },
    ],
  });
  vi.stubGlobal("fetch", async () =>
    Response.json({
      at: machine.observedAtUtc,
      machine,
      sources: {},
      diagnostics: [],
      capabilities: [],
    }),
  );
  const server = await createPeaMcpServer({ hostBaseUrl: "http://127.0.0.1:9" });
  const client = new Client({ name: "bounded-discovery", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);
    await client.connect(ct);
    const result = await client.callTool({ name: "pe_find", arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(text).not.toContain("HELD_SENTINEL");
    expect(text.length).toBeLessThan(65536);
    expect(JSON.parse(text).machine.revit.sessions[0].holdings[0].holdings.elementCount).toBe(
      53139,
    );
  } finally {
    await client.close();
    await server.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
