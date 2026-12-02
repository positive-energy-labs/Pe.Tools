import { afterEach, expect, it, vi } from "vite-plus/test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createPeaMcpServer } from "../src/server.ts";
import { peDo, peRead } from "../src/pea/capability-tools.ts";
import { actionReceiptSchema } from "@pe/agent-contracts";
import { peRoutes } from "../src/pea/product-catalog.generated.ts";
import { bodyText } from "./body-text.ts";

const input = {
  kind: "page",
  slug: "flow",
  title: "Flow",
  html: "<!doctype html><title>Flow</title><p>Flow</p>",
};
afterEach(() => vi.unstubAllGlobals());

it("admits the publication arm without changing the key-shaped read/do arms", () => {
  expect(peDo.inputSchema.safeParse(input).success).toBe(true);
  expect(peDo.inputSchema.safeParse({ key: "op:example" }).success).toBe(true);
  expect(peRead.inputSchema.safeParse(input).success).toBe(false);
  expect(peDo.inputSchema.safeParse({ ...input, target: { id: "dev" } }).success).toBe(false);
  expect(peDo.inputSchema.safeParse({ ...input, slug: "../escape" }).success).toBe(false);
});

it("serializes publication as a real MCP PNG block without scope/catalog scans", async () => {
  const capture = {
    mimeType: "image/png",
    data: "cG5n",
    width: 1000,
    height: 600,
    sha256: "a".repeat(64),
    url: `http://host/captures/${"a".repeat(64)}.png`,
  };
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(String(url));
    expect(new URL(url).pathname).toBe(peRoutes["actions.admit"].path);
    const admission = JSON.parse(await bodyText(init));
    expect(admission).toEqual({
      id: expect.any(String),
      key: "page.publish",
      target: { kind: "host" },
      input,
    });
    return Response.json(
      actionReceiptSchema.parse({
        ...admission,
        caller: { kind: "pea", context: "fixture", thread: "thread" },
        basis: null,
        state: "succeeded",
        steps: [],
        prepared: { state: "ready", value: null },
        recovery: [],
        startedAt: new Date().toISOString(),
        result: {
          ok: true,
          kind: "page",
          slug: "flow",
          title: "Flow",
          key: "page:@pages/flow",
          openUrl: "http://host/pages/flow/",
          capture,
        },
      }),
    );
  });
  const server = await createPeaMcpServer({
    hostBaseUrl: "http://host",
    caller: { kind: "pea", context: "fixture", thread: "thread" },
  });
  const client = new Client({ name: "fixture", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(right);
    await client.connect(left);
    const tools = await client.listTools();
    expect(
      tools.tools
        .map((tool) => tool.name)
        .filter((name) => name.startsWith("pe_"))
        .sort(),
    ).toEqual(["pe_do", "pe_feedback", "pe_find", "pe_page_append", "pe_read"]);
    expect(tools.tools.find((tool) => tool.name === "pe_do")?.inputSchema.type).toBe("object");
    const result = await client.callTool({ name: "pe_do", arguments: input });
    expect(result.isError).not.toBe(true);
    const content = result.content as Array<{
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }>;
    expect(JSON.parse(content[0]!.text!)).toEqual({
      ok: true,
      kind: "page",
      slug: "flow",
      title: "Flow",
      key: "page:@pages/flow",
      openUrl: "http://host/pages/flow/",
      capture: {
        mimeType: "image/png",
        width: 1000,
        height: 600,
        sha256: capture.sha256,
        url: capture.url,
      },
    });
    expect(content[1]).toEqual({ type: "image", mimeType: "image/png", data: capture.data });
    expect(content).toHaveLength(2);
    expect(calls).toHaveLength(1);
  } finally {
    await client.close();
    await server.close();
  }
});

// Run red before the fix (2026-12-01): a refused publication threw a bare sentence, so the
// transcript could not say where it stopped.
it("returns a refused publication as a typed failure that names its phase", async () => {
  const failed =
    (phase: "check" | "capture" | "save") => async (_url: string, init: RequestInit) => {
      const admission = JSON.parse(await bodyText(init));
      return Response.json(
        actionReceiptSchema.parse({
          ...admission,
          caller: { kind: "pea", context: "fixture", thread: "thread" },
          basis: null,
          state: "failed",
          error: `${phase} stopped it`,
          status: 409,
          ...(phase === "save" ? {} : { notDispatched: true }),
          ...(phase === "save"
            ? {}
            : {
                refusal: { kind: "domain", code: `page.${phase}`, message: `${phase} stopped it` },
              }),
          steps: [],
          prepared: phase === "save" ? { state: "ready", value: null } : { state: "unprepared" },
          recovery: [],
          startedAt: new Date().toISOString(),
        }),
      );
    };
  const server = await createPeaMcpServer({
    hostBaseUrl: "http://host",
    caller: { kind: "pea", context: "fixture", thread: "thread" },
  });
  const client = new Client({ name: "fixture", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(right);
    await client.connect(left);
    for (const phase of ["check", "capture", "save"] as const) {
      vi.stubGlobal("fetch", failed(phase));
      const result = await client.callTool({ name: "pe_do", arguments: input });
      expect(result.isError).toBe(true);
      const [text] = result.content as Array<{ text: string }>;
      expect(JSON.parse(text!.text)).toEqual({
        ok: false,
        kind: "page",
        slug: "flow",
        title: "Flow",
        phase,
        error: `${phase} stopped it`,
      });
    }
  } finally {
    await client.close();
    await server.close();
  }
});
