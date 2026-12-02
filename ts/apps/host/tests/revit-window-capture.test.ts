import { captureReceiptSchema } from "@pe/agent-contracts";
import { toContent } from "@pe/mcps/server";
import { withInvocationContext } from "@pe/runtime/context";
import { Context, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { createHash } from "node:crypto";
import { readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { createCaptureViewTool } from "../../../packages/mcps/src/shared/capture-view.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { capturesRoute, PictureCaptureStore } from "../src/captures-route.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { RevitWindowSdk, revitWindowCaptureRoute } from "../src/revit-window-capture.ts";
import { pictureCaptures } from "./effect-test.ts";

const selector = { session: "revit-2025" };
const captureRoutes = Layer.merge(capturesRoute, revitWindowCaptureRoute);
const identity = admittedRequestIdentity({ kind: "human", via: "local" }, {});
const host = "http://127.0.0.1:42100";
const post = (body: unknown) =>
  new Request(`${host}/captures/revit-window`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("the host has a typed refusal when the SDK cannot capture a Revit window", async () => {
  const web = HttpRouter.toWebHandler(
    revitWindowCaptureRoute.pipe(HttpRouter.provideRequest(PictureCaptureStore.layer())),
  );
  try {
    const response = await web.handler(post(selector), Context.make(RequestIdentity, identity));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ problem: "capture.sdk-contract-unavailable" });
  } finally {
    await web.dispose();
  }
});

test("Pea can select a Revit window using an SDK session without a document", () => {
  const tool = createCaptureViewTool(() => Promise.reject(Error("unexpected document call")));
  expect(tool.inputSchema.safeParse({ revitWindow: selector }).success).toBe(true);
  expect(tool.inputSchema.safeParse({}).success).toBe(false);
});

test("Revit window capture keeps untouched bytes and gives Pea MCP image content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-window-capture-"));
  const root = join(dir, "store");
  const store = pictureCaptures(root);
  const web = HttpRouter.toWebHandler(captureRoutes, { disableLogger: true });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1uoAAAAASUVORK5CYII=",
    "base64",
  );
  const filePath = join(dir, "window.png");
  const process = {
    executable: "Revit.exe",
    pid: 501,
    processStartUtc: "2026-12-02T12:15:00.000Z",
  };
  const frame = {
    state: "ok",
    evidenceKind: "untouched",
    observationId: "window-observation-1",
    capturedAt: "2026-12-02T12:16:00.000Z",
    hwnd: 617,
    pid: 501,
    dpi: 96,
    width: 1,
    height: 1,
    filePath,
  };
  const resolved = {
    id: selector.session,
    pid: process.pid,
    processStartUtc: process.processStartUtc,
    sourceRoot: hostOwnership.sourceRoot,
    installedRoot: null,
    payload: "checkout",
    buildStamp: null,
    how: null,
    observedAtUtc: null,
    origin: null,
  };
  const success = { exitCode: 0, diagnostics: [], resolved, result: frame };
  const minimized = {
    exitCode: 3,
    diagnostics: [{ code: "session.see-minimized", detail: "The window is minimized.", fix: null }],
    resolved,
    result: null,
  };
  const list = vi.fn(() => Effect.succeed([{ id: selector.session, process }]));
  const see = vi.fn(() =>
    Effect.succeed<{
      exitCode: number;
      diagnostics: typeof minimized.diagnostics;
      resolved: typeof resolved;
      result: typeof frame | null;
    }>(success),
  );
  const context = Context.make(RequestIdentity, identity).pipe(
    Context.add(PictureCaptureStore, store),
    Context.add(RevitWindowSdk, { list, see }),
  );
  const capture = async (body: unknown) => {
    const response = await web.handler(post(body), context);
    expect(response.status, await response.clone().text()).toBe(200);
    return captureReceiptSchema.parse((await response.json()).capture);
  };
  try {
    await writeFile(filePath, png);
    const first = await capture(selector);
    expect(first.window).toMatchObject({
      evidenceKind: "untouched",
      observationId: "window-observation-1",
      capturedAt: frame.capturedAt,
      hwnd: 617,
      pid: 501,
      dpi: 96,
      width: 1,
      height: 1,
    });
    expect(first.origin).toBe("human");
    expect(first.sha).toBe(createHash("sha256").update(png).digest("hex"));
    expect(see).toHaveBeenLastCalledWith({ id: selector.session });

    see.mockReturnValueOnce(
      Effect.succeed({
        ...success,
        result: { ...frame, observationId: "window-observation-2" },
      }),
    );
    const second = await capture({ ...selector, previous: first.window });
    expect(see).toHaveBeenLastCalledWith({ id: selector.session, hwnd: frame.hwnd });
    expect(second.id).not.toBe(first.id);
    expect(second.sha).toBe(first.sha);
    expect(second.window?.observationId).toBe("window-observation-2");
    expect(await readdir(join(root, "blobs"))).toEqual([`${first.sha}.png`]);
    expect((await store.list()).map((receipt) => receipt.id)).toEqual([second.id, first.id]);

    see.mockReturnValueOnce(Effect.succeed(minimized));
    const refusal = await web.handler(post(selector), context);
    expect(refusal.status).toBe(409);
    expect(await refusal.json()).toMatchObject({
      problem: "session.see-minimized",
      diagnostics: minimized.diagnostics,
    });
    const gone = { code: "session.see-window-gone", detail: "The window closed.", fix: null };
    see.mockReturnValueOnce(Effect.succeed({ ...minimized, diagnostics: [gone] }));
    const closed = await web.handler(post({ ...selector, previous: first.window }), context);
    expect(await closed.json()).toMatchObject({ problem: gone.code, diagnostics: [gone] });
    see.mockReturnValueOnce(Effect.succeed({ ...success, result: { ...frame, dpi: 120 } }));
    const stale = await web.handler(post({ ...selector, previous: first.window }), context);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ problem: "capture.stale" });
    const sent = see.mock.calls.length;
    list.mockReturnValueOnce(
      Effect.succeed([{ id: selector.session, process: { ...process, pid: 502 } }]),
    );
    const replaced = await web.handler(post({ ...selector, previous: first.window }), context);
    expect(await replaced.json()).toMatchObject({ problem: "capture.stale" });
    expect(see).toHaveBeenCalledTimes(sent);
    expect(await store.list()).toHaveLength(2);

    const pea = Context.add(
      context,
      RequestIdentity,
      admittedRequestIdentity(
        {
          kind: "pea",
          thread: "window-test",
          context: "window-test",
        },
        {},
      ),
    );
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      web.handler(new Request(input, init), pea),
    );
    const tool = createCaptureViewTool(() => Promise.reject(Error("unexpected document call")));
    const modelOutput = await withInvocationContext({ hostBaseUrl: host, headers: {} }, async () =>
      toContent(tool, await tool.execute(tool.inputSchema.parse({ revitWindow: selector }), {})),
    );
    expect(modelOutput.content).toEqual([
      { type: "text", text: expect.stringContaining("untouched window pixels, 1x1px") },
      { type: "image", mimeType: "image/png", data: png.toString("base64") },
    ]);
    expect((await store.list())[0]?.origin).toBe("agent");

    // A corrupt blob is never delivered as image evidence even if its metadata still exists.
    await writeFile(store.blobPath(first.sha), Buffer.from("different bytes"));
    expect((await web.handler(new Request(`${host}${first.url}`), context)).status).toBe(404);
  } finally {
    vi.unstubAllGlobals();
    await web.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
