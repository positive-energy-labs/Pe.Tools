import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HttpRouter } from "effect/http";
import { expect, test, vi } from "vite-plus/test";
import { hostRevitState } from "../src/host-ownership.ts";
import { instancesReadingsRoute } from "../src/session-route.ts";
import { hostResourceObserver } from "../src/resource-adapters.ts";
import { runHostChild } from "@pe/host-internal/host-child";
import type { ReadingFrame } from "@pe/agent-contracts";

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
  expect(hostRevitState).toEqual({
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
    expect((await http("read=sessions")).status).toBe(503);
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
    expect(runHostChild).not.toHaveBeenCalled();
  } finally {
    await dispose();
  }
});
