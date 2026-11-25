// @vitest-environment jsdom
// Drive 7 fix line 2: /fans with two documents open spun "Finding the open document" beside the picker.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { RegistryContext } from "@effect/atom-react";
import { RouterProvider, createRootRoute, createRouter } from "@tanstack/react-router";
import { createMemoryEntryHistory } from "#/shell/router-entry-history";
import { appAtomRegistry } from "#/shell/owner";
import { peReadings } from "#/host/resource-stream";
import { readingAtom } from "#/host/resource-state";
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture";
import { TooltipProvider } from "@pe/kit/lang/tooltip";
import { SentenceLine } from "#/frame/line-sentence";
import { ShellKernelRoot } from "./kernel-root";
import { ShellLineScope } from "./line-scope";
import { TypedShell } from "./typed-shell";

const world = vi.hoisted(() => ({
  inventory: null as unknown,
  machine: null as unknown,
  atoms: new Map<unknown, string>(),
}));
vi.mock("#/shell/owner", async (original) => {
  const real = await original<typeof import("#/shell/owner")>();
  return {
    ...real,
    useOwned: (registry: never, atom: never) => {
      const kind = world.atoms.get(atom);
      return kind ? world[kind as "inventory" | "machine"] : real.useOwned(registry, atom);
    },
  };
});
vi.mock("#/host/resource-state", async (original) => ({
  ...(await original<typeof import("#/host/resource-state")>()),
  useInventory: () => world.inventory,
}));
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test.each([true, false])("two documents show a picker (admitted: %s)", async (admitted) => {
  peReadings.subscribe = () => () => {};
  world.atoms.set(readingAtom({ kind: "inventory" }, peReadings), "inventory");
  world.atoms.set(readingAtom({ kind: "machine" }, peReadings), "machine");
  const doc = (openId: string) => ({
    openId,
    key: fixtureDocumentKey({ session: "s1", openId }),
    title: openId,
    address: null,
    isActive: false,
    isFamilyDocument: false,
  });
  world.inventory = {
    state: "ready",
    observation: {
      sessions: [
        { sessionId: "s1", connected: true, processId: 1, openDocuments: [doc("a"), doc("b")] },
      ],
    },
  };
  // The machine census never answers here: no census can make one of two documents the sole one.
  world.machine = { state: "pending" };
  const { admit } = await import("../../../../tests/journey-fixtures/fans-witness.test-support.ts");
  const fans = (await admit()).presenter;
  const Tool = () => (
    <TooltipProvider>
      <ShellLineScope compact={false}>
        <SentenceLine />
        <TypedShell module={fans.typed} fingerprint={fans.workFingerprint} />
      </ShellLineScope>
    </TooltipProvider>
  );
  const root = createRootRoute({
    component: admitted
      ? () => (
          <ShellKernelRoot>
            <Tool />
          </ShellKernelRoot>
        )
      : Tool,
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryEntryHistory({
      initialEntries: [admitted ? "/fans" : "/fans?target=open%3Astale%3Astale"],
    }),
  });
  await router.load();
  render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
  );
  const picker = await screen.findByRole("button", { name: "Choose a document" });
  expect(picker.closest("[data-sentence]")).not.toBeNull();
  if (admitted) {
    expect(screen.queryByText("Finding the open document")).toBeNull();
    expect(document.querySelectorAll("[aria-busy]")).toHaveLength(0);
    expect(screen.getByText("Several documents are open; choose one.")).toBeTruthy();
  }
  fireEvent.click(picker);
  const documents = await screen.findByRole("listbox", { name: /Open documents/ });
  expect(
    within(documents)
      .getAllByRole("option")
      .map((row) => row.dataset.key),
  ).toEqual([
    fixtureDocumentKey({ session: "s1", openId: "a" }),
    fixtureDocumentKey({ session: "s1", openId: "b" }),
  ]);
});
