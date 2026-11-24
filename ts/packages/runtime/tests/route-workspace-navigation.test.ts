import { memoryLanding } from "../src/route-workspace.ts";
import { fixtureDocumentKey } from "../../agent-contracts/tests/document-fixture.ts";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { bindWork, workKey } from "@pe/agent-contracts";
import { RouteWorkspace, type RouteDocumentStore } from "../src/route-workspace.ts";

test("instance discovery validates actual persisted Work and never reads, creates, or migrates a scope", async () => {
  const scope = bindWork("family", fixtureDocumentKey("project:file:c:/models/saved.rvt"));
  const getState = vi.fn(async () => null);
  const setState = vi.fn(async () => {});
  const store: RouteDocumentStore = {
    getState,
    setState,
    ...memoryLanding(),
    moveState: async () => false,
    listState: async () => ({
      records: [
        {
          targetKey: workKey(scope),
          route: "family",
          value: { version: 1, schemaVersion: 1, revision: 5, doc: { authored: "kept-private" } },
        },
        { targetKey: "open-work", route: "register", value: [] },
        { targetKey: "family/target:relative.rvt", route: "family", value: {} },
      ],
      unindexed: 2,
      unreadable: 1,
      truncated: false,
    }),
  };
  const workspace = new RouteWorkspace({
    store,
    registrations: [
      {
        spec: {
          route: "family",
          title: "Family",
          description: "Test",
          schema: z.object({ authored: z.string().default("") }),
        },
      },
    ],
  });
  const result = await workspace.instances();
  expect(result).toMatchObject({ available: true, unindexed: 2, unreadable: 2, truncated: false });
  expect(result.works).toEqual([
    {
      id: workKey(scope),
      scope,
      route: "family",
      title: "Family",
      revision: 5,
      state: "ready",
      unfinished: 0,
    },
  ]);
  expect(JSON.stringify(result)).not.toContain("kept-private");
  expect(getState).not.toHaveBeenCalled();
  expect(setState).not.toHaveBeenCalled();
});
