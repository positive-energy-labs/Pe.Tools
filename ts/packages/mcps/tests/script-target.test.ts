import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../host-contracts/tests/agent/document-fixture.ts";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { buildCapabilities } from "../src/pea/capabilities.ts";
import { peDo, pePageAppend, peRead } from "../src/pea/capability-tools.ts";
import { peRoutes } from "../src/pea/product-catalog.generated.ts";
import { canonicalDo } from "../../../apps/host/tests/canonical-do-fixture.mjs";
import { fakeRuntimeHost } from "./runtime-host-fixture.ts";
import { machineFixture } from "../../host-contracts/tests/agent/machine-fixture.ts";
import { createHash } from "node:crypto";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// Mutants: drop the dispatched document key; bypass the no-target refusal; infer a Page's target;
// drop receiptTarget's key. Each must fail through the actual Pea door, not a resolver helper.
test.each(["read", "do"])(
  "%s names the non-active lifetime in the request and receipt, and requires an explicit key",
  async (door) => {
    const tool = door === "read" ? peRead : peDo;
    const base = await fakeRuntimeHost("http://127.0.0.1:9");
    vi.stubEnv("PE_CONTEXT", "test-context");
    const key = "script:@demo/src/Run.cs";
    const ref = fixtureDocumentKey("brodie");
    const destination = {
      kind: "document",
      key: ref,
      fence: fixtureFence({ openId: "brodie-lifetime" }),
    };
    const operations = hostOpCatalog.filter((op) => op.key === "scripting.execute");
    let helperVersion = 1;
    const bundle = (version: number) => ({
      files: [
        { path: "src/Run.cs", bytesBase64: Buffer.from("Result(Helper.V);").toString("base64") },
        {
          path: "src/Helper.cs",
          bytesBase64: Buffer.from(`class Helper { const int V=${version}; }`).toString("base64"),
        },
        { path: "pod.json", bytesBase64: Buffer.from('{"id":"demo"}').toString("base64") },
      ],
    });
    const members = (value: ReturnType<typeof bundle>) =>
      value.files.map((file) => ({
        path: file.path,
        sha256: createHash("sha256").update(Buffer.from(file.bytesBase64, "base64")).digest("hex"),
        sizeBytes: 1,
      }));
    const originalBundle = bundle(1);
    const capabilities = buildCapabilities({
      ops: operations,
      routes: [],
      skills: [],
      packages: [
        {
          id: "demo",
          folder: "demo",
          diagnostics: [],
          members: [
            ...members(originalBundle),
            { path: "pages/compare/index.html", sha256: "a".repeat(64), sizeBytes: 1 },
          ],
          contributions: [
            { key, sourcePath: "src/Run.cs", title: "Run", description: "", mode: "ReadOnly" },
            {
              key: "page:@demo/pages/compare",
              sourcePath: "pages/compare/index.html",
              title: "Compare",
              description: "",
              projection: { pane: "page" },
            },
          ],
        },
      ],
    });
    const admitted: Record<string, unknown>[] = [];
    let sourceAvailable = true;
    const events: unknown[] = [];
    const act = canonicalDo(base, async (requested) =>
      sourceAvailable && requested === key
        ? { mode: "ReadOnly", sourceBundle: bundle(helperVersion) }
        : undefined,
    );
    vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      if (url.pathname === peRoutes["capabilities.act"].path) return act(request);
      if (url.pathname === "/pe/capabilities")
        return Response.json({
          at: new Date().toISOString(),
          machine: machineFixture(),
          sources: {},
          diagnostics: [],
          capabilities,
        });
      if (url.pathname === "/ops") return Response.json({ operations, bridgeSessionId: "s" });
      if (url.pathname === "/call")
        return Response.json({
          sessions: [
            {
              sessionId: "s",
              connected: true,
              openDocuments: [
                {
                  openId: "chadds-lifetime",
                  key: fixtureDocumentKey("chadds"),
                  fence: fixtureFence({ openId: "chadds-lifetime" }),
                  title: "Chadds",
                  isActive: true,
                  isFamilyDocument: false,
                },
                {
                  key: ref,
                  openId: destination.fence.openId,
                  fence: destination.fence,
                  title: "Brodie",
                  isActive: false,
                  isFamilyDocument: false,
                },
              ],
            },
          ],
        });
      if (url.pathname === "/pages/demo--compare/events" && request.method === "POST") {
        events.push(await request.json());
        return Response.json({ seq: events.length });
      }
      if (url.pathname === "/actions") {
        if (request.method === "GET") return Response.json([]);
        const body = (await request.json()) as Record<string, unknown>;
        admitted.push(body);
        return Response.json({
          ...body,
          caller: { kind: "human", via: "local" },
          basis: null,
          state: "succeeded",
          result: { status: "Succeeded", data: { title: "Brodie" } },
          steps: [],
          prepared: { state: "unprepared" },
          recovery: [],
          startedAt: new Date().toISOString(),
        });
      }
      throw Error(`Unexpected request ${url}`);
    });
    const run = (extra: Record<string, unknown>) =>
      tool.execute({ key, timeoutSeconds: 30, ...extra }, undefined);
    const refused = await run({});
    expect(refused).toMatchObject({
      ok: false,
      content: expect.stringContaining("missing"),
    });
    expect(admitted).toHaveLength(0);
    const exact = await run({ documentKey: ref });
    expect(exact).toMatchObject({ ok: true, target: { documentKey: ref } });
    expect(admitted.at(-1)).toMatchObject({
      target: destination,
      input: { sourceBundle: originalBundle, permissionMode: "ReadOnly" },
    });
    if (door === "do") {
      expect(
        await pePageAppend.execute(
          { key: "page:@demo/pages/compare", event: { type: "note" } },
          undefined,
        ),
      ).toEqual({ seq: 1 });
      expect(events).toEqual([{ type: "note" }]);
    }
    helperVersion = 2;
    const fresh = await run({ target: { kind: "document", key: ref } });
    expect(fresh).toMatchObject({
      ok: true,
      target: { documentKey: ref },
    });
    expect(admitted).toHaveLength(2);
    expect(admitted.at(-1)).toMatchObject({
      target: destination,
      input: { sourceBundle: bundle(2) },
    });
    sourceAvailable = false;
    const unavailable = await run({ documentKey: ref });
    expect(unavailable).toMatchObject({
      ok: false,
      [door === "do" ? "refusal" : "result"]: {
        kind: "refused",
        code: "capability.unavailable",
      },
    });
    expect(admitted).toHaveLength(2);
  },
);
