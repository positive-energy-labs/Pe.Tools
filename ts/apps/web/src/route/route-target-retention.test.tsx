// @vitest-environment jsdom
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { renderHook, cleanup } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { address } from "@pe/agent-contracts";
import { useRouteTarget } from "./route-target";
import { createShellKernel } from "../shell/kernel";
import { KernelContext } from "../shell/kernel-scope";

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
            ? [
                {
                  key,
                  // A roster row resolves only once it has published its fence (target.ts:229).
                  fence: fixtureFence({ openId }),
                  openId,
                  title: "Retained",
                  address: saved,
                  isFamilyDocument: false,
                },
              ]
            : [],
        },
      ],
    },
  });
  world.inventory = inventory("original");
  const registry = AtomRegistry.make();
  const kernel = createShellKernel({
    sendPlace: async () => ({ kind: "refused", reason: "closed" }),
  });
  const view = kernel.frame.view();
  const snapshot = kernel.frame.read(view);
  if (!snapshot) throw Error("Expected initial frame");
  const hook = renderHook(
    ({ target }: { target: string | null }) =>
      useRouteTarget({ needs: "document" }, registry, undefined, target),
    {
      initialProps: { target: null as string | null },
      wrapper: ({ children }) => (
        <KernelContext value={{ ...kernel, view, snapshot }}>{children}</KernelContext>
      ),
    },
  );
  expect(hook.result.current).toMatchObject({
    documentKey: null,
    busy: false,
    resolution: { kind: "choose", reason: "missing" },
  });
  hook.rerender({ target: key });
  expect(hook.result.current.resolution).toMatchObject({ kind: "resolved", target: { key } });
  world.inventory = inventory(null);
  hook.rerender({ target: key });
  expect(hook.result.current.resolution).toEqual({ kind: "choose", reason: "document-closed" });
  expect(hook.result.current.documentKey).toBe(key);
  world.inventory = inventory("reopened");
  hook.rerender({ target: key });
  expect(hook.result.current.resolution).toMatchObject({
    kind: "resolved",
    target: { key, fence: { openId: "reopened" } },
  });
  hook.unmount();
  registry.dispose();
});
