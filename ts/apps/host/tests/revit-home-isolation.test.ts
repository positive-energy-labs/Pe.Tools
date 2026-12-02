import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HttpRouter } from "effect/http";
import { expect, test, vi } from "vite-plus/test";
import { hostOwnership, hostRevitState, hostState } from "../src/host-ownership.ts";
import { instancesReadingsRoute, runPeRevitCli } from "../src/session-route.ts";
import { hostResourceObserver } from "../src/resource-adapters.ts";
import { runHostChild } from "@pe/host-internal/host-child";
import type { ReadingFrame } from "@pe/agent-contracts";
import { Effect, Fiber, Queue } from "effect";
import { readBootstrapIdle } from "../src/bootstrap.ts";
import { machineSources, type MachineSources } from "../src/machine.ts";
import { createUpdateReader, updateAdmissionKind } from "../src/update-reader.ts";
import { connectTestBridge, registerTestBridge } from "./bridge-fixture.ts";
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

function refreshFixtureMachine(sources: MachineSources) {
  return machineOwner({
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
  }).refresh();
}

function fixtureUpdate() {
  return createUpdateReader({
    file: updateAdmissionKind.in(hostState()),
    run: async () => {
      throw Error("The isolated fixture does not run an updater");
    },
    installed: false,
    pid: process.pid,
  });
}

test("a matching runtime identity without a home census row gets no acknowledgement or Machine PID", async () => {
  const sdk = vi.mocked(runHostChild).mockReturnValue(
    sdkAnswer(
      replay("session-list", {
        result: { sessions: [], processReadErrors: [], unreadableReceipts: [] },
      }),
    ),
  );
  const journal = testJournal();
  try {
    await settle(
      Effect.scoped(
        Effect.gen(function* () {
          const { bridge, outgoing, connection } = yield* registerTestBridge(4242);
          const outcome = yield* Effect.race(
            Fiber.join(connection).pipe(Effect.as("closed")),
            Queue.take(outgoing).pipe(Effect.as("acknowledged")),
          );
          expect(outcome).toBe("closed");
          expect(yield* Queue.size(outgoing)).toBe(0);
          const machine = yield* Effect.promise(() =>
            refreshFixtureMachine(machineSources(journal, bridge, fixtureUpdate())),
          );
          expect(machine.revit.sessions).toEqual([]);
          expect(machine.revit.unclassifiedAttachments).toEqual([]);
        }).pipe(Effect.provide(RevitBridgeLive)),
      ),
    );
  } finally {
    sdk.mockReset();
  }
});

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
    const update = fixtureUpdate();
    const journal = testJournal();
    await settle(
      Effect.scoped(
        Effect.gen(function* () {
          const { bridge, ack } = yield* connectTestBridge(row.process.pid);
          expect(ack.registrationAck?.accepted).toBe(true);
          const sources = machineSources(journal, bridge, update);
          expect(yield* sources.sessions(row.process.pid)).toMatchObject([row]);
          const packet = yield* Effect.promise(() => refreshFixtureMachine(sources));
          expect(packet.revit).toMatchObject({
            sessions: [{ row: { id: row.id }, attachment: { pid: row.process.pid } }],
            unclassifiedAttachments: [],
          });
        }).pipe(Effect.provide(RevitBridgeLive)),
      ),
    );
    expect(calls).toContainEqual(["session", "list", "--all", "--json"]);
    expect(calls).toContainEqual(["session", "list", "--pid", "4242", "--json"]);
    expect(calls).toContainEqual(["session", "list", "--id", "4242", "--json"]);
  } finally {
    stub.mockReset();
  }
});
