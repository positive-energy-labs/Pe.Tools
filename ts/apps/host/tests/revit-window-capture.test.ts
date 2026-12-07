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
import { RevitBridge } from "@pe/host-internal/bridge";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import {
  decodeVerbEnvelope,
  sessionSeeArgv,
  type Diagnostic,
  type ControlledActive,
} from "@pe/host-contracts/pe-revit-contract";
import { capturesRoute, PictureCaptureStore } from "../src/captures-route.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { RevitWindowSdk, revitWindowCaptureRoute } from "../src/revit-window-capture.ts";
import { RunRegistry } from "../src/run-registry.ts";
import { pictureCaptures, testRegistry } from "./effect-test.ts";
import { replayAnswer } from "./sdk-replay.ts";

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

test("Pea can select a Revit window using an SDK session without a document", () => {
  const tool = createCaptureViewTool(() => Promise.reject(Error("unexpected document call")));
  expect(tool.inputSchema.safeParse({ revitWindow: selector }).success).toBe(true);
  expect(tool.inputSchema.safeParse({}).success).toBe(false);
  expect(
    tool.inputSchema.safeParse({ revitWindow: selector, documentKey: "fixture-project" }).success,
  ).toBe(false);
});

test("Revit window capture keeps untouched bytes and gives Pea MCP image content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-window-capture-"));
  const root = join(dir, "store");
  const store = pictureCaptures(root);
  const runs = testRegistry();
  const web = HttpRouter.toWebHandler(
    captureRoutes.pipe(Layer.provide(Layer.succeed(RunRegistry, runs))),
    { disableLogger: true },
  );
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
    id: selector.session,
    phase: "captured",
    state: "ok" as const,
    kind: "untouched" as const,
    requestId: null,
    lifecycle: null,
    observationId: "window-observation-1",
    capturedAtUtc: "2026-12-02T12:16:00.0000000+00:00",
    hwnd: 617,
    processId: 501,
    processStartUtc: process.processStartUtc,
    dpi: 96,
    width: 1,
    height: 1,
    resultsFile: filePath,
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
  expect(
    decodeVerbEnvelope(
      "session see",
      JSON.parse(replayAnswer(sessionSeeArgv({ id: selector.session }), success)),
    ).result,
  ).toEqual(frame);
  const minimized = {
    exitCode: 3,
    diagnostics: [
      { code: "session.see-minimized", detail: "The window is minimized.", fix: null, data: null },
    ] satisfies Diagnostic[],
    resolved,
    result: null,
  };
  const receiptPath = join(dir, "descriptor.json");
  const row: Pick<ControlledActive, "id" | "process" | "custody" | "execution" | "receipt"> = {
    id: selector.session,
    process,
    custody: "controlled",
    execution: { allowed: true, code: null, detail: null },
    receipt: {
      payload: "checkout",
      buildStamp: null,
      generationId: "test-generation",
      generationRoot: dir,
      overridePath: null,
      receiptPath,
    },
  };
  const list = vi.fn(() => Effect.succeed([row]));
  const see = vi.fn(() =>
    Effect.succeed<{
      exitCode: number;
      diagnostics: readonly Diagnostic[];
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
      capturedAt: frame.capturedAtUtc,
      hwnd: 617,
      pid: 501,
      dpi: 96,
      width: 1,
      height: 1,
    });
    expect(first.origin).toBe("human");
    expect(first.sha).toBe(createHash("sha256").update(png).digest("hex"));
    expect(see).toHaveBeenLastCalledWith({ id: selector.session, expectSession: receiptPath });

    see.mockReturnValueOnce(
      Effect.succeed({
        ...success,
        result: { ...frame, observationId: "window-observation-2" },
      }),
    );
    const second = await capture({ ...selector, previous: first.window });
    expect(see).toHaveBeenLastCalledWith({
      id: selector.session,
      hwnd: frame.hwnd,
      expectSession: receiptPath,
    });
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
      diagnostics: [
        { code: "session.see-minimized", detail: "The window is minimized.", fix: null },
      ],
    });
    const gone = {
      code: "session.see-window-gone",
      detail: "The window closed.",
      fix: null,
      data: null,
    } satisfies Diagnostic;
    see.mockReturnValueOnce(Effect.succeed({ ...minimized, diagnostics: [gone] }));
    const closed = await web.handler(post({ ...selector, previous: first.window }), context);
    expect(await closed.json()).toMatchObject({
      problem: gone.code,
      diagnostics: [{ code: gone.code, detail: gone.detail, fix: null }],
    });
    see.mockReturnValueOnce(Effect.succeed({ ...success, result: { ...frame, dpi: 120 } }));
    const stale = await web.handler(post({ ...selector, previous: first.window }), context);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ problem: "capture.stale" });
    const sent = see.mock.calls.length;
    list.mockReturnValueOnce(Effect.succeed([{ ...row, process: { ...process, pid: 502 } }]));
    const replaced = await web.handler(post({ ...selector, previous: first.window }), context);
    expect(await replaced.json()).toMatchObject({ problem: "capture.stale" });
    expect(see).toHaveBeenCalledTimes(sent);
    list.mockReturnValueOnce(Effect.succeed([{ ...row, custody: "unknown" }]));
    const unknown = await web.handler(post(selector), context);
    expect(await unknown.json()).toMatchObject({ problem: "capture.session-unavailable" });
    expect(see).toHaveBeenCalledTimes(sent);
    list.mockReturnValueOnce(
      Effect.succeed([
        { ...row, execution: { allowed: false, code: "session.no-match", detail: "foreign" } },
      ]),
    );
    const foreign = await web.handler(post(selector), context);
    expect(await foreign.json()).toMatchObject({ problem: "capture.session-unavailable" });
    expect(see).toHaveBeenCalledTimes(sent);
    see.mockReturnValueOnce(
      Effect.succeed({
        ...success,
        result: { ...frame, processStartUtc: "2026-12-02T12:15:00.001Z" },
      }),
    );
    const otherGeneration = await web.handler(post(selector), context);
    expect(await otherGeneration.json()).toMatchObject({ problem: "capture.stale" });
    expect(await store.list()).toHaveLength(2);

    const run = { thread: "window-test", turn: "capture-turn" };
    const pea = Context.add(
      context,
      RequestIdentity,
      admittedRequestIdentity(
        {
          kind: "pea",
          thread: "window-test",
          context: "window-test",
          run,
          root: run,
        },
        {},
      ),
    );
    const unauthorized = await web.handler(post(selector), pea);
    expect(unauthorized.status).toBe(403);
    expect(await unauthorized.json()).toMatchObject({ problem: "capture.caller-refused" });
    runs.allowBrowserMessage(run.thread, "local-send", {});
    expect(runs.register(run, [], "local-send")).toBe(true);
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

test("Revit window capture resolves a connected Host bridge sessionId to its SDK session ID", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-window-capture-bridge-"));
  const store = pictureCaptures(join(dir, "store"));
  const runs = testRegistry();
  const bridgeStub = {
    list: Effect.succeed([
      {
        sessionId: "session-61e033bcccfbd729",
        sdkSessionId: "desk-smoke",
        connected: true,
      },
    ]),
  } as unknown as RevitBridge["Service"];
  const web = HttpRouter.toWebHandler(
    captureRoutes.pipe(
      Layer.provide(Layer.succeed(RunRegistry, runs)),
      Layer.provide(Layer.succeed(RevitBridge, bridgeStub)),
    ),
    { disableLogger: true },
  );
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1uoAAAAASUVORK5CYII=",
    "base64",
  );
  const filePath = join(dir, "window.png");
  await writeFile(filePath, png);
  const process = {
    executable: "Revit.exe",
    pid: 502,
    processStartUtc: "2026-12-07T16:53:13.000Z",
  };
  const list = vi.fn((id: string) =>
    Effect.succeed(
      id === "desk-smoke"
        ? [
            {
              id: "desk-smoke",
              process,
              custody: "controlled" as const,
              execution: { allowed: true, code: null, detail: null },
              receipt: {
                payload: "checkout" as const,
                buildStamp: null,
                generationId: "gen",
                generationRoot: dir,
                overridePath: dir,
                receiptPath: join(dir, "descriptor.json"),
              },
            },
          ]
        : [],
    ),
  );
  const see = vi.fn(() =>
    Effect.succeed({
      exitCode: 0,
      diagnostics: [],
      resolved: {
        id: "desk-smoke",
        pid: process.pid,
        processStartUtc: process.processStartUtc,
        sourceRoot: hostOwnership.sourceRoot,
        installedRoot: null,
        payload: "checkout",
        buildStamp: null,
        how: null,
        observedAtUtc: null,
        origin: null,
      },
      result: {
        id: "desk-smoke",
        phase: "captured",
        state: "ok" as const,
        kind: "untouched" as const,
        requestId: null,
        lifecycle: null,
        observationId: "obs-bridge-1",
        capturedAtUtc: "2026-12-07T16:54:00.0000000+00:00",
        hwnd: 777,
        processId: process.pid,
        processStartUtc: process.processStartUtc,
        dpi: 96,
        width: 1,
        height: 1,
        resultsFile: filePath,
      },
    }),
  );
  const context = Context.empty().pipe(
    Context.add(RequestIdentity, identity),
    Context.add(PictureCaptureStore, store),
    Context.add(RevitWindowSdk, { list, see }),
  );
  try {
    const res = await web.handler(post({ session: "session-61e033bcccfbd729" }), context);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { capture: { window: { sdkSession: { session: string } } } };
    expect(body.capture.window.sdkSession.session).toBe("desk-smoke");
    expect(list).toHaveBeenCalledWith("desk-smoke");
  } finally {
    await web.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
