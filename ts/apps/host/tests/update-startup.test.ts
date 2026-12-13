import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serviceFilePath } from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { expect, test } from "vite-plus/test";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { recordRevitConnection } from "../src/update-startup.ts";

test("installed Revit connections persist the first observation of each session", async () => {
  const rootPath = await mkdtemp(join(tmpdir(), "pe-revit-startup-"));
  const serviceName = "pe-revit-startup-test";
  const tree = stateTree(rootPath);
  const config = { lane: "installed" as const, rootPath, serviceName, stateTree: () => tree };
  const path = `${serviceFilePath(rootPath, serviceName)}.${process.pid}.revit.json`;
  const readMarker = async () => JSON.parse(await readFile(path, "utf8"));

  recordRevitConnection("first-session", config);
  await expect.poll(readMarker).toMatchObject({ pid: process.pid });
  const first = await readMarker();
  expect(first).toEqual({ pid: process.pid, connections: { "first-session": expect.any(String) } });
  expect(new Date(first.connections["first-session"]).toISOString()).toBe(
    first.connections["first-session"],
  );

  recordRevitConnection("first-session", config);
  recordRevitConnection("second-session", config);
  await expect.poll(readMarker).toEqual({
    pid: process.pid,
    connections: { ...first.connections, "second-session": expect.any(String) },
  });
});
