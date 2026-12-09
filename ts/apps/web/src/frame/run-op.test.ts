// @vitest-environment jsdom
/** The transport switch: in process only inside Revit and only for transaction-free effects. */
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const host = vi.hoisted(() => ({ admitOp: vi.fn(), readOp: vi.fn() }));
vi.mock("#/frame/host-call", () => host);
const submitAction = vi.hoisted(() => vi.fn());
vi.mock("@pe/mcps/actions", () => ({ submitAction }));

const { runOp } = await import("./run-op");
const documentTarget = {
  key: "doc-1",
  fence: { incarnationId: "revit-1", openId: "open-1", keyEpoch: 3 },
  session: "session-1",
};

const posted: { kind: string; id?: string; key?: string }[] = [];
function embed(options?: { reply?: boolean; throwOnPost?: Error; throwOnListen?: Error }) {
  const listeners: ((event: { data: unknown }) => void)[] = [];
  (window as unknown as { chrome: unknown }).chrome = {
    webview: {
      addEventListener: (_: string, hear: (event: { data: unknown }) => void) => {
        if (options?.throwOnListen) throw options.throwOnListen;
        listeners.push(hear);
      },
      removeEventListener: () => {},
      postMessage: (message: { kind: string; id?: string; key?: string }) => {
        posted.push(message);
        if (options?.throwOnPost) throw options.throwOnPost;
        if (message.kind === "pe.op" && options?.reply !== false)
          queueMicrotask(() =>
            listeners.forEach((hear) =>
              hear({
                data: {
                  kind: "pe.op.result",
                  id: message.id,
                  ok: true,
                  verdict: "ok",
                  result: { rows: [] },
                },
              }),
            ),
          );
      },
    },
  };
}
beforeEach(() => {
  posted.length = 0;
  host.admitOp.mockResolvedValue({ state: "succeeded", result: { symbolId: 7 } });
  host.readOp.mockResolvedValue({ rows: [] });
});
afterEach(() => {
  vi.useRealTimers();
  delete (window as { chrome?: unknown }).chrome;
  vi.clearAllMocks();
});

test("embedded Read, Navigate and Handoff go in process as pe.op", async () => {
  embed();
  expect(await runOp("revit.read.commands.list", {}, documentTarget)).toMatchObject({ ok: true });
  expect(await runOp("revit.context.navigate", { viewId: 3 }, documentTarget)).toMatchObject({
    ok: true,
  });
  expect(
    await runOp("revit.apply.command.execute", { commandId: "ID_X" }, documentTarget),
  ).toMatchObject({
    ok: true,
  });
  expect(posted.map(({ kind, key }) => [kind, key])).toEqual([
    ["pe.op", "revit.read.commands.list"],
    ["pe.op", "revit.context.navigate"],
    ["pe.op", "revit.apply.command.execute"],
  ]);
  expect(posted.every(({ id }) => /^[0-9a-f-]{36}$/.test(id ?? ""))).toBe(true);
  expect(host.readOp).not.toHaveBeenCalled();
  expect(host.admitOp).not.toHaveBeenCalled();
});

test("embedded ModelWrite leaves the overlay and journals on Host", async () => {
  embed();
  expect(await runOp("revit.apply.family.place", { symbolId: 7 }, documentTarget)).toMatchObject({
    ok: true,
    result: { symbolId: 7 },
  });
  expect(posted).toEqual([{ kind: "pe.focus-return" }]);
  expect(host.admitOp).toHaveBeenCalledWith(
    "revit.apply.family.place",
    { symbolId: 7 },
    documentTarget,
  );
});

test("embedded SessionWrite leaves the overlay and journals on Host", async () => {
  embed();
  expect(
    await runOp("revit.apply.parameters-service-cache.refresh", {}, documentTarget),
  ).toMatchObject({
    ok: true,
    outcome: "ok",
  });
  expect(posted).toEqual([{ kind: "pe.focus-return" }]);
  expect(host.admitOp).toHaveBeenCalledWith(
    "revit.apply.parameters-service-cache.refresh",
    {},
    documentTarget,
  );
});

test("in a browser, reads go to /call and every other effect to /actions", async () => {
  await runOp("revit.read.commands.list", {}, documentTarget);
  expect(host.readOp).toHaveBeenCalledWith("revit.read.commands.list", {}, "doc-1", "session-1");
  await runOp("revit.context.navigate", { viewId: 3 }, documentTarget);
  expect(host.admitOp).toHaveBeenCalledWith(
    "revit.context.navigate",
    { viewId: 3 },
    documentTarget,
  );
  expect(posted).toEqual([]);
});

test("a write with no document refuses before any door", async () => {
  embed();
  expect(await runOp("revit.apply.family.place", { symbolId: 7 }, null)).toMatchObject({
    ok: false,
    outcome: "refused",
    verdict: "refused",
    error: { code: "NoDocument" },
  });
  expect(host.admitOp).not.toHaveBeenCalled();
  expect(posted).toEqual([]);
});

test("admitOp submits the exact document lifetime and session", async () => {
  const { admitOp } =
    await vi.importActual<typeof import("#/frame/host-call")>("#/frame/host-call");
  await admitOp("revit.apply.family.place", { symbolId: 7 }, documentTarget);
  expect(submitAction).toHaveBeenCalledWith(
    expect.objectContaining({
      key: "revit.apply.family.place",
      target: { kind: "document", ...documentTarget },
      input: { symbolId: 7 },
    }),
    "",
    30_000,
  );
});

test("a write with a document key but no fence refuses before leaving the overlay", async () => {
  embed();
  expect(
    await runOp("revit.apply.family.place", { symbolId: 7 }, { ...documentTarget, fence: null }),
  ).toMatchObject({
    ok: false,
    outcome: "refused",
    error: { code: "NoDocumentFence" },
  });
  expect(host.admitOp).not.toHaveBeenCalled();
  expect(posted).toEqual([]);
});

test("a read still accepts a document key before a fence is available", async () => {
  await expect(
    runOp("revit.read.commands.list", {}, { key: "doc-1", fence: null, session: null }),
  ).resolves.toMatchObject({
    ok: true,
  });
  expect(host.readOp).toHaveBeenCalledWith("revit.read.commands.list", {}, "doc-1", null);
  expect(host.admitOp).not.toHaveBeenCalled();
});

test.each([
  ["unknown", "unknown", "unknown"],
  ["incomplete", "unknown", "unknown"],
  ["failed", "failed", "failed"],
  ["cancelled", "failed", "cancelled"],
] as const)("Host receipt %s is shown as %s", async (state, outcome, verdict) => {
  host.admitOp.mockResolvedValue({ state, error: "Revit did not finish" });
  expect(await runOp("revit.context.navigate", { viewId: 3 }, documentTarget)).toEqual({
    ok: false,
    outcome,
    verdict,
    error: { code: state, message: "Revit did not finish" },
  });
});

test.each(["failed", "cancelled"] as const)(
  "a %s receipt before dispatch is refused",
  async (state) => {
    host.admitOp.mockResolvedValue({ state, notDispatched: true, error: "Revit is busy" });
    expect(await runOp("revit.context.navigate", { viewId: 3 }, documentTarget)).toMatchObject({
      ok: false,
      outcome: "refused",
      error: { code: state, message: "Revit is busy" },
    });
  },
);

test("30 s NoReply timeout on the page door returns unknown, not refused", async () => {
  vi.useFakeTimers();
  embed({ reply: false });
  const pending = runOp("revit.context.navigate", { viewId: 3 }, documentTarget);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await pending).toMatchObject({
    ok: false,
    outcome: "unknown",
    verdict: "unknown",
    error: { code: "NoReply" },
  });
});

test("a Host rejection that confirms no dispatch is refused", async () => {
  host.admitOp.mockRejectedValueOnce(
    Object.assign(new Error("Document closed"), { notDispatched: true }),
  );
  expect(await runOp("revit.context.navigate", { viewId: 3 }, documentTarget)).toMatchObject({
    ok: false,
    outcome: "refused",
    error: { code: "HostError", message: "Document closed" },
  });
});

test("post-send exceptions return unknown, not refused", async () => {
  host.admitOp.mockRejectedValueOnce(new Error("connection reset"));
  expect(await runOp("revit.apply.family.place", { symbolId: 7 }, documentTarget)).toEqual({
    ok: false,
    outcome: "unknown",
    verdict: "unknown",
    error: { code: "HostError", message: "connection reset" },
  });

  host.readOp.mockRejectedValueOnce(new Error("socket closed"));
  expect(await runOp("revit.read.commands.list", {}, documentTarget)).toEqual({
    ok: false,
    outcome: "unknown",
    verdict: "unknown",
    error: { code: "HostError", message: "socket closed" },
  });

  embed({ throwOnPost: new Error("webview detached") });
  expect(await runOp("revit.context.navigate", { viewId: 3 }, documentTarget)).toEqual({
    ok: false,
    outcome: "unknown",
    verdict: "unknown",
    error: { code: "PostFailed", message: "webview detached" },
  });
});

test("a detached Host action returns unknown, not refused", async () => {
  host.admitOp.mockResolvedValueOnce({
    state: "detached",
    id: "act-1",
    key: "revit.apply.family.place",
    acceptance: "unknown",
  });
  expect(await runOp("revit.apply.family.place", { symbolId: 7 }, documentTarget)).toMatchObject({
    ok: false,
    outcome: "unknown",
    verdict: "unknown",
    error: { code: "Detached" },
  });
});

test("pre-send pe.focus-return throw returns refused and never calls admitOp", async () => {
  embed({ throwOnPost: new Error("webview detached") });
  expect(await runOp("revit.apply.family.place", { symbolId: 7 }, documentTarget)).toEqual({
    ok: false,
    outcome: "refused",
    verdict: "refused",
    error: { code: "FocusReturnFailed", message: "webview detached" },
  });
  expect(host.admitOp).not.toHaveBeenCalled();
});

test("pre-send listener setup failure in viaPage returns refused and leaves no timer", async () => {
  vi.useFakeTimers();
  embed({ throwOnListen: new Error("webview unavailable") });
  expect(await runOp("revit.context.navigate", { viewId: 3 }, documentTarget)).toEqual({
    ok: false,
    outcome: "refused",
    verdict: "refused",
    error: { code: "DoorUnavailable", message: "webview unavailable" },
  });
  expect(posted).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});
