// @vitest-environment jsdom
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { renderHook, cleanup } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { address } from "@pe/agent-contracts";
import { useRouteTarget } from "./route-target";

const world = vi.hoisted(() => ({ inventory: {} as unknown }));
vi.mock("#/host/resource-state", async (original) => ({
  ...(await original<typeof import("#/host/resource-state")>()),
  readingAtom: (request: { kind: string }) => request,
}));
vi.mock("#/shell/owner", async (original) => ({
  ...(await original<typeof import("#/shell/owner")>()),
  useOwned: (_registry: unknown, atom: { kind: string } | null) =>
    atom?.kind === "inventory" ? world.inventory : null,
}));
afterEach(cleanup);

test("the key keeps Work through closure and binds the reopened document", () => {
  const key = fixtureDocumentKey("project:file:c:/models/retained.rvt");
  const saved = address("C:/Models/Retained.rvt");
  const inventory = (openId: string | null) => ({
    state: "ready",
    observation: {
      sessions: [
        {
          sessionId: "session",
          connected: true,
          openDocuments: openId
            ? [{ key, openId, title: "Retained", address: saved, isFamilyDocument: false }]
            : [],
        },
      ],
    },
  });
  world.inventory = inventory("original");
  const registry = AtomRegistry.make();
  const hook = renderHook(() => useRouteTarget({ needs: "document" }, registry, undefined, key));
  expect(hook.result.current.resolution).toMatchObject({ kind: "resolved", target: { key } });
  world.inventory = inventory(null);
  hook.rerender();
  expect(hook.result.current.resolution).toEqual({ kind: "choose", reason: "document-closed" });
  expect(hook.result.current.documentKey).toBe(key);
  world.inventory = inventory("reopened");
  hook.rerender();
  expect(hook.result.current.resolution).toMatchObject({
    kind: "resolved",
    target: { key, ref: { openId: "reopened" } },
  });
  hook.unmount();
  registry.dispose();
});
