import { routeAddress, type WorkKey } from "@pe/host-contracts/agent";
import type { RouteWorkspace } from "@pe/runtime";
import { expect, test } from "vite-plus/test";
import { readWorkCensus } from "../src/navigation.ts";

const makeWork = (id: string, scope: WorkKey) => ({
  id,
  route: scope.route,
  title: `${scope.route} work`,
  scope,
  state: "ready" as const,
  revision: 1,
  unfinished: true,
});

test("readWorkCensus links file-bound settings Work to /settings while keeping other file Work unlinked", async () => {
  const settingsWork = makeWork("work-settings", {
    binding: "file",
    route: "settings",
    file: { home: "user", path: "Settings/ducts.json" },
  });
  const podFileWork = makeWork("work-pod", {
    binding: "file",
    route: "pods",
    file: { home: "user", path: "Pods/example/pod.json" },
  });
  const workspace = {
    instances: async () => ({
      available: true,
      truncated: false,
      unreadable: 0,
      works: [settingsWork, podFileWork],
    }),
  } as unknown as RouteWorkspace;

  const census = await readWorkCensus(workspace);

  expect(census.works).toEqual([
    expect.objectContaining({
      id: "work-settings",
      url: routeAddress("settings").link(),
      reason: null,
    }),
    expect.objectContaining({
      id: "work-pod",
      url: null,
      reason: "A file's Work resumes from the file in Settings or Pods, not a document route.",
    }),
  ]);
});
