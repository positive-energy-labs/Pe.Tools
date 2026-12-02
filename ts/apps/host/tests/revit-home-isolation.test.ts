import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HttpRouter } from "effect/http";
import { expect, test, vi } from "vite-plus/test";
import { hostOwnership, hostRevitState, hostState } from "../src/host-ownership.ts";
import { instancesReadingsRoute, runPeRevitCli } from "../src/session-route.ts";
import { hostResourceObserver } from "../src/resource-adapters.ts";
import { runHostChild } from "@pe/host-internal/host-child";
import type { ReadingFrame } from "@pe/agent-contracts";
import { Effect } from "effect";
import { readBootstrapIdle } from "../src/bootstrap.ts";
import { machineSources } from "../src/machine.ts";
import { createUpdateReader, updateAdmissionKind } from "../src/update-reader.ts";
import { connectTestBridge } from "./bridge-fixture.ts";
import { machineOwner, settle, testJournal } from "./effect-test.ts";
import { machineFixture } from "../../../packages/agent-contracts/tests/machine-fixture.ts";
import { RevitBridgeLive } from "../src/bridge.ts";
import { replay } from "./sdk-replay.ts";
import { docOpenArgv } from "@pe/host-contracts/pe-revit-contract";

vi.mock("@pe/host-internal/host-child", async (original) => ({
  ...(await original<typeof import("@pe/host-internal/host-child")>()),
  runHostChild: vi.fn(() => {
    throw Error("The isolated host tried to start the machine SDK");
  }),
}));

function deskReading(): Promise<ReadingFrame> {
  return new Promise((resolve) => {
    const release = hostResourceObserver()({ kind: "sdk", read: "recents" }, (frame) => {
      release();
      resolve(frame);
    });
  });
}

test("the Desk's SDK reading and the HTTP relay only see the isolated home's recent files", async () => {
  expect(hostRevitState).toMatchObject({
    kind: "isolated",
    recentsFile: join(process.env.PE_TOOLS_PRODUCT_HOME!, "Revit", "recents.json"),
  });
  if (hostRevitState.kind !== "isolated") throw Error("The test requires an isolated home");
  const { handler, dispose } = HttpRouter.toWebHandler(
    instancesReadingsRoute(() => {
      throw Error("The recents reading does not need a Machine census");
    }),
  );
  const http = (query: string) =>
    handler(new Request(`http://127.0.0.1/instances/readings?${query}`));
  try {
    expect(await deskReading()).toMatchObject({ value: { result: { recents: [] } } });
    expect((await http("read=doctor")).status).toBe(503);
    const row = {
      year: 2025,
      title: "Fixture Coordination",
      path: "C:/Fixture/Coordination.rvt",
      rank: 1,
      savedYear: 2025,
      isCloud: false,
      region: null,
      modelGuid: null,
      projectGuid: null,
    };
    const recents = [
      row,
      { ...row, year: 2026, title: "Fixture Mechanical", path: "C:/Fixture/Mechanical.rvt" },
    ];
    await mkdir(dirname(hostRevitState.recentsFile), { recursive: true });
    await writeFile(hostRevitState.recentsFile, JSON.stringify(recents));
    expect(await deskReading()).toMatchObject({ value: { result: { recents } } });
    expect(await (await http("read=recents&year=25")).json()).toEqual({
      result: { recents: [row] },
    });
    await expect(settle(runPeRevitCli(docOpenArgv({ source: "recent:Missing" })))).rejects.toThrow(
      "No recent document in this home matches",
    );
    expect(runHostChild).not.toHaveBeenCalled();
    vi.mocked(runHostChild).mockReturnValueOnce(sdkAnswer(replay("session-list")));
    await settle(runPeRevitCli(docOpenArgv({ source: "ReCeNt:fixture coordination", id: "4242" })));
    expect(runHostChild).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(["open", row.path, "--id", "4242"]),
      expect.any(Object),
    );
  } finally {
    await dispose();
  }
});

const sdkAnswer = (stdout: string) =>
  Effect.succeed({ stdout, stderr: "", exitCode: 0, output: stdout });

test("both census calls carry only the home's roots and Machine joins its controlled bridge", async () => {
  const expectedEnv = {
    PE_SESSION_FILES_ROOT: join(hostOwnership.rootPath, "sdk", "files"),
    PE_SESSION_REGISTRY_ROOT: join(hostOwnership.rootPath, "sdk", "registry"),
  };
  const row = {
    ...machineFixture([{ session: "fixture", documents: [] }]).revit.sessions![0]!.row,
    id: "4242",
    process: {
      pid: 4242,
      executable: "fixture.exe",
      processStartUtc: new Date(1000).toISOString(),
    },
  };
  const calls: string[][] = [];
  const stub = vi.mocked(runHostChild).mockImplementation((_command, args, options) => {
    expect(options?.env).toMatchObject(expectedEnv);
    const verb = args.slice(args.indexOf("session"));
    calls.push(verb);
    if (args.includes("--holdings"))
      return sdkAnswer(replay("doc-list", { resolved: row.process }));
    if (args.includes("doc")) return sdkAnswer(replay("doc-list", { resolved: row.process }));
    return sdkAnswer(
      replay("session-list", {
        result: { sessions: [row], processReadErrors: [], unreadableReceipts: [] },
      }),
    );
  });
  try {
    await expect(readBootstrapIdle()).rejects.toThrow("Close every Revit");
    const update = createUpdateReader({
      file: updateAdmissionKind.in(hostState()),
      run: async () => {
        throw Error("The isolated fixture does not run an updater");
      },
      installed: false,
      pid: process.pid,
    });
    const journal = testJournal();
    await settle(
      Effect.scoped(
        Effect.gen(function* () {
          const { bridge, ack } = yield* connectTestBridge(row.process.pid);
          expect(ack.registrationAck?.accepted).toBe(true);
          const sources = machineSources(journal, bridge, update);
          expect(yield* sources.sessions(row.process.pid)).toMatchObject([row]);
          const owner = machineOwner({
            ...sources,
            host: async () => {
              throw Error("This fixture has no host claim");
            },
            peers: async () => [],
            sessions: () => settle(sources.sessions()),
            documents: (process) => settle(sources.documents(process)),
            holdings: (process) => settle(sources.holdings(process)),
            years: () => settle(sources.years()),
            attachments: () => settle(sources.attachments()),
          });
          const packet = yield* Effect.promise(() => owner.refresh());
          expect(packet.revit).toMatchObject({
            sessions: [{ row: { id: row.id }, attachment: { pid: row.process.pid } }],
            unclassifiedAttachments: [],
          });
        }).pipe(Effect.provide(RevitBridgeLive)),
      ),
    );
    expect(calls).toContainEqual(["session", "list", "--all", "--json"]);
    expect(calls).toContainEqual(["session", "list", "--pid", "4242", "--json"]);
  } finally {
    stub.mockReset();
  }
});
