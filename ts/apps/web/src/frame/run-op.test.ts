// @vitest-environment jsdom
/** The transport switch: in process only inside Revit and only for transaction-free effects. */
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const host = vi.hoisted(() => ({ submit: vi.fn(), call: vi.fn() }));
vi.mock("@pe/mcps/actions", () => ({ submitAction: host.submit }));
vi.mock("#/host/client", () => ({ callHostRpc: host.call }));

const { effectOf, runOp } = await import("./run-op");

const posted: { kind: string; id?: string; key?: string }[] = [];
function embed() {
  const listeners: ((event: { data: unknown }) => void)[] = [];
  (window as unknown as { chrome: unknown }).chrome = {
    webview: {
      addEventListener: (_: string, hear: (event: { data: unknown }) => void) =>
        listeners.push(hear),
      removeEventListener: () => {},
      postMessage: (message: { kind: string; id?: string; key?: string }) => {
        posted.push(message);
        if (message.kind === "pe.op")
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
  host.submit.mockResolvedValue({ state: "succeeded", result: { symbolId: 7 } });
  host.call.mockResolvedValue({ rows: [] });
});
afterEach(() => {
  delete (window as { chrome?: unknown }).chrome;
  vi.clearAllMocks();
});

test("effects come from the generated catalog", () => {
  expect(effectOf("revit.catalog.loaded-families")).toBe("Read");
  expect(effectOf("project.home.set")).toBe("ModelWrite");
});

test("embedded Read, Navigate and Handoff go in process as pe.op", async () => {
  embed();
  for (const [key, request] of [
    ["revit.read.commands.list", {}],
    ["revit.context.navigate", { viewId: 3 }],
    ["revit.apply.command.execute", { commandId: "ID_X" }],
  ] as const) {
    expect(await runOp(key, request as never, "doc-1")).toMatchObject({ ok: true });
    expect(posted.at(-1)).toMatchObject({ kind: "pe.op", key, request });
    expect(posted.at(-1)!.id).toMatch(/^[0-9a-f-]{36}$/);
  }
  expect(host.call).not.toHaveBeenCalled();
  expect(host.submit).not.toHaveBeenCalled();
});

test("embedded ModelWrite leaves the overlay and journals on Host", async () => {
  embed();
  expect(await runOp("revit.apply.family.place", { symbolId: 7 }, "doc-1")).toMatchObject({
    ok: true,
    result: { symbolId: 7 },
  });
  expect(posted).toEqual([{ kind: "pe.focus-return" }]);
  expect(host.submit).toHaveBeenCalledWith(
    expect.objectContaining({
      key: "revit.apply.family.place",
      target: { kind: "document", key: "doc-1" },
    }),
    "",
    30_000,
  );
});

test("in a browser, reads go to /call and every other effect to /actions", async () => {
  await runOp("revit.read.commands.list", {}, "doc-1");
  expect(host.call).toHaveBeenCalledWith("revit.read.commands.list", {}, { documentKey: "doc-1" });
  await runOp("revit.context.navigate", { viewId: 3 }, "doc-1");
  expect(host.submit).toHaveBeenCalledWith(
    expect.objectContaining({ key: "revit.context.navigate" }),
    "",
    30_000,
  );
  expect(posted).toEqual([]);
});

test("a write with no document refuses before any door", async () => {
  expect(await runOp("revit.apply.family.place", { symbolId: 7 }, null)).toMatchObject({
    ok: false,
    error: { code: "NoDocument" },
  });
  expect(host.submit).not.toHaveBeenCalled();
});

test("a failed journal row comes back as a refusal", async () => {
  host.submit.mockResolvedValue({ state: "failed", error: "Revit is busy" });
  expect(await runOp("revit.context.navigate", { viewId: 3 }, "doc-1")).toEqual({
    ok: false,
    verdict: "failed",
    error: { code: "failed", message: "Revit is busy" },
  });
});
