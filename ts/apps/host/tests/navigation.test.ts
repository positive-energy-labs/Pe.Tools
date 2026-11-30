import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { z } from "zod";
import { address, bindWork, workKey } from "@pe/agent-contracts";
import type { RouteWorkspaceRegistration } from "@pe/runtime";
import { createPeRoutes } from "../src/pe-routes.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { readWorkCensus } from "../src/navigation.ts";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});
const temporary = async () => {
  const directory = await mkdtemp(join(tmpdir(), "pe-navigation-"));
  directories.push(directory);
  return directory;
};
const registration = (route = "families"): RouteWorkspaceRegistration => ({
  spec: {
    route,
    title: route === "families" ? "Family Foundry" : route,
    description: "Navigation proof",
    schema: z.object({ secret: z.string().default("") }).prefault({}),
  },
});
const envelope = { version: 1, schemaVersion: 1, revision: 3, doc: { secret: "PRIVATE-RAW-WORK" } };
const filename = (targetKey: string, route: string) =>
  `${createHash("sha256").update(`${route}:${targetKey}`).digest("hex")}.json`;
const bytes = async (directory: string) =>
  Promise.all(
    (await readdir(directory))
      .sort()
      .map(async (file) => [file, await readFile(join(directory, file), "utf8")]),
  );

test("HTTP navigation preserves the Work address across open, ambiguous and closed rosters", async () => {
  const store = fileRouteDocumentStore(stateFixture(await temporary()));
  const scope = bindWork("families", fixtureDocumentKey(address("C:\\Models\\A.rvt")));
  await store.setState({ targetKey: workKey(scope), route: "families", value: envelope });
  let documents = [
    { session: "process-incarnation", openId: "open-lifetime", address: scope.target },
  ];
  const app = createPeRoutes({
    registrations: [registration()],
    store,
    navigation: { documents: async () => documents },
  });
  const read = () => readWorkCensus(app.workspace);
  expect((await app.fetch(new Request("http://host/pe/navigation"))).status).toBe(404);
  const linked = (await read()).works[0]!;
  const url = new URL(linked.url!, "http://host");
  expect(url.pathname).toBe("/families");
  expect(url.searchParams.get("target")).toBe(scope.target);
  await store.setState({
    targetKey: workKey(scope),
    route: "families",
    value: { ...envelope, revision: 4 },
  });
  expect((await read()).works[0]!.revision).toBe(4);
  documents = [...documents, { ...documents[0]!, session: "another-process" }];
  expect((await read()).works[0]?.url).toBe(linked.url);
  documents = [];
  expect((await read()).works[0]?.url).toBe(linked.url);
});

test("discovery reports transplanted Work identity without mutating its file", async () => {
  const directory = await temporary();
  const store = fileRouteDocumentStore(stateFixture(directory));
  const scope = bindWork("families", fixtureDocumentKey(address("C:\\Models\\A.rvt")));
  const other = bindWork("families", fixtureDocumentKey(address("C:\\Models\\B.rvt")));
  await store.setState({ targetKey: workKey(scope), route: "families", value: envelope });
  const path = join(directory, filename(workKey(scope), "families"));
  const content = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...content, targetKey: workKey(other) }));
  const before = await bytes(directory);
  expect(await store.listState!()).toMatchObject({ records: [], unreadable: 1 });
  expect(await bytes(directory)).toEqual(before);
});
