import { createServer } from "node:net";
import { expect, test, vi } from "vite-plus/test";
import { attachBrowser } from "../src/browser.ts";
import { revitSessionEndpoint } from "../src/revit-session.ts";

const id = "test-session";
const row = { id, case: "controlled-active", devtoolsPort: 9227, process: { pid: 100 } };
const processes = [
  { ProcessId: 300, ParentProcessId: 200, Name: "MSEdgeWebView2.EXE" },
  { ProcessId: 200, ParentProcessId: 100, Name: "intermediate.exe" },
  { ProcessId: 100, ParentProcessId: 1, Name: "Revit.exe" },
];
const snapshot = { listeners: [300], processes };

test("requires a controlled-active match and finds Revit among the listener's ancestors", async () => {
  const list = vi.fn(async () => [{ ...row, id: "different" }, row]);
  const probe = vi.fn(async () => snapshot);
  await expect(revitSessionEndpoint(id, list, probe)).resolves.toBe("http://127.0.0.1:9227");
  expect(list).toHaveBeenCalledExactlyOnceWith(id);
  expect(probe).toHaveBeenCalledExactlyOnceWith(9227);
});

test("an exact Revit attachment verifies the SDK and listener ancestry against process start", async () => {
  const processStartUtc = "2026-12-04T14:00:00.000Z";
  const expected = { pid: 100, startedAt: Date.parse(processStartUtc) };
  const active = {
    ...row,
    custody: "controlled",
    bridge: { bridge: "ready", sessionDescriptor: "fixture/Pe.App.session.json" },
    process: { pid: 100, processStartUtc },
  };
  const list = async () => [active];
  const current = processes.map((process) => ({
    ...process,
    StartUtc: process.ProcessId === 100 ? processStartUtc : "2026-12-04T14:00:01.000Z",
  }));
  const probe = vi.fn(async () => ({ ...snapshot, processes: current }));
  await expect(revitSessionEndpoint(id, list, probe, expected)).resolves.toBe(
    "http://127.0.0.1:9227",
  );
  await expect(
    revitSessionEndpoint(id, list, probe, { ...expected, startedAt: expected.startedAt + 1 }),
  ).rejects.toMatchObject({ code: "RevitSessionUnavailable", outcome: "not-sent" });
  expect(probe).toHaveBeenCalledTimes(1);
  await expect(
    revitSessionEndpoint(
      id,
      async () => [{ ...active, bridge: { bridge: "not-read" } }],
      probe,
      expected,
    ),
  ).rejects.toThrow("session descriptor");
  expect(probe).toHaveBeenCalledTimes(1);
  await expect(
    revitSessionEndpoint(
      id,
      list,
      async () => ({
        ...snapshot,
        processes: current.map((process) =>
          process.ProcessId === 100
            ? { ...process, StartUtc: "2026-12-04T14:00:02.000Z" }
            : process,
        ),
      }),
      expected,
    ),
  ).rejects.toMatchObject({ code: "RevitSessionUnavailable", outcome: "not-sent" });
});

test.each([
  { rows: [], message: /controlled-active/ },
  { rows: [row, row], message: /controlled-active/ },
  { rows: [{ ...row, id: "different" }], message: /controlled-active/ },
  { rows: [{ ...row, case: "observed-active" }], message: /controlled-active/ },
  { rows: [{ ...row, devtoolsPort: undefined }], message: /debugging port/ },
  { rows: [{ ...row, devtoolsPort: 65536 }], message: /debugging port/ },
  { rows: [{ ...row, process: { pid: 0 } }], message: /Revit PID/ },
])("refuses session data before probing listeners ($rows)", async ({ rows, message }) => {
  const probe = vi.fn(async () => snapshot);
  await expect(revitSessionEndpoint(id, async () => rows, probe)).rejects.toMatchObject({
    code: "RevitSessionUnavailable",
    outcome: "not-sent",
    message: expect.stringMatching(message),
  });
  expect(probe).not.toHaveBeenCalled();
});

test.each([
  { report: { ...snapshot, listeners: [] }, message: /single CDP listener/ },
  { report: { ...snapshot, listeners: [300, 400] }, message: /single CDP listener/ },
  {
    report: {
      ...snapshot,
      processes: [{ ...processes[0]!, Name: "msedge.exe" }, ...processes.slice(1)],
    },
    message: /WebView2 process under Revit/,
  },
  {
    report: {
      ...snapshot,
      processes: [{ ...processes[0]!, ParentProcessId: 400 }, ...processes.slice(1)],
    },
    message: /WebView2 process under Revit/,
  },
])("refuses an unverified listener ($message)", async ({ report, message }) => {
  await expect(
    revitSessionEndpoint(
      id,
      async () => [row],
      async () => report,
    ),
  ).rejects.toMatchObject({
    code: "RevitSessionUnavailable",
    outcome: "not-sent",
    message: expect.stringMatching(message),
  });
});

test("refuses combined Revit session and explicit endpoint before invoking the SDK", async () => {
  await expect(attachBrowser({ revitSession: id, endpoint: 9227 })).rejects.toMatchObject({
    code: "InvalidOptions",
    outcome: "not-sent",
  });
});

test.skipIf(process.platform !== "win32")(
  "Windows probe finds a real loopback listener and refuses the wrong process",
  async () => {
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = listener.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP address");
      await expect(
        revitSessionEndpoint(id, async () => [{ ...row, devtoolsPort: address.port }]),
      ).rejects.toMatchObject({
        code: "RevitSessionUnavailable",
        message: expect.stringMatching(/is not a WebView2 process under Revit/),
      });
    } finally {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  },
);
