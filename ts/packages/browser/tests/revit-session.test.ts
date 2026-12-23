import { createServer } from "node:net";
import { expect, test } from "vite-plus/test";
import { attachBrowser, revitSessionEndpoint } from "../src/index.ts";

const id = "test-session";
const row = { id, case: "controlled-active", devtoolsPort: 9227, process: { pid: 100 } };
const processes = [
  { ProcessId: 300, ParentProcessId: 200, Name: "MSEdgeWebView2.EXE" },
  { ProcessId: 200, ParentProcessId: 100, Name: "intermediate.exe" },
  { ProcessId: 100, ParentProcessId: 1, Name: "Revit.exe" },
];
const snapshot = { listeners: [300], processes };

test("requires a controlled-active match and finds Revit among the listener's ancestors", async () => {
  const seenIds: string[] = [];
  const seenPorts: number[] = [];
  const endpoint = await revitSessionEndpoint(
    id,
    async (requested) => {
      seenIds.push(requested);
      return [{ ...row, id: "different" }, row];
    },
    async (port) => {
      seenPorts.push(port);
      return snapshot;
    },
  );
  expect(endpoint).toBe("http://127.0.0.1:9227");
  expect(seenIds).toEqual([id]);
  expect(seenPorts).toEqual([9227]);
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
  let probed = false;
  await expect(
    revitSessionEndpoint(
      id,
      async () => rows,
      async () => {
        probed = true;
        return snapshot;
      },
    ),
  ).rejects.toMatchObject({
    code: "RevitSessionUnavailable",
    outcome: "not-sent",
    message: expect.stringMatching(message),
  });
  expect(probed).toBe(false);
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
  await expect(
    attachBrowser({ revitSession: id, endpoint: 9227, direct: true }),
  ).rejects.toMatchObject({
    code: "InvalidArgument",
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
