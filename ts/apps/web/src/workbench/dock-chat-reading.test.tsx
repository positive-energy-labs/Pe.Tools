// @vitest-environment jsdom
import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { workFingerprintSchema } from "@pe/agent-contracts";
import { module as chat } from "../chat/route";
// Load the lazy drawing before timing fixture readiness; this witness measures labels, not compilation.
import "../chat/chat-drawing";
import { mountTypedRoute } from "../shell/typed-mount";
import { TypedChrome } from "#/frame/chrome";
import { StandaloneBand } from "../shell/band.test-support";
import { dockChatAddress } from "./hosted-route";
import { PaneActionSlots } from "../shell/contributions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});
test.each(["/pumps?fixture=scene", "/pipe-systems?fixture=navigation"])(
  "Pea beside %s settles from its fixture without contacting the host",
  async (href) => {
    window.history.replaceState({}, "", href);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
    const fetch = vi.fn(() => {
      throw Error("Fixture must not contact the host");
    });
    vi.stubGlobal("fetch", fetch);
    let search = new URL(href, "http://pe.local").searchParams;
    const address = dockChatAddress(
      withTestHistory({
        read: () => search,
        write: (next) => {
          search = next;
        },
        subscribe: () => () => {},
      }),
    );
    const mount = mountTypedRoute(
      chat,
      {
        admission: testAdmission,
        address,
        fixture: address.read().get("fixture"),
        target: { kind: "host" },
        work: { address: null, open: null },
        custody: { current: () => true },
      },
      workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    );
    function Panel() {
      useSyncExternalStore(mount.subscribe, mount.revision, mount.revision);
      return (
        <StandaloneBand>
          <PaneActionSlots>
            <TypedChrome mount={mount} />
          </PaneActionSlots>
        </StandaloneBand>
      );
    }
    const router = createRouter({
      routeTree: createRootRoute({ component: Panel }),
      history: createMemoryHistory({ initialEntries: [href] }),
    });
    try {
      await router.load();
      const page = render(<RouterProvider router={router} />);
      await waitFor(
        () => {
          expect(page.getByRole("button", { name: "New thread" })).toBeTruthy();
          expect(page.getByRole("region", { name: "Threads" }).getAttribute("aria-busy")).not.toBe(
            "true",
          );
          expect(page.getByRole("region", { name: "Threads" }).textContent).not.toContain(
            "Reading",
          );
          expect(mount.value().state).toBe("ready");
        },
        { timeout: 5000 },
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(mount.value().publication?.origin).toMatchObject({ kind: "fixture" });
      fireEvent.click(await page.findByRole("button", { name: "Choose the Revit document" }));
      const picker = await page.findByRole("listbox", { name: "Revit document" });
      expect(within(picker).getByRole("option", { name: "Operations Demo.rvt" })).toBeTruthy();
      fireEvent.keyDown(picker, { key: "Escape" });
      expect(await page.findByText("Is Branch B2 sized right?")).toBeTruthy();
      expect(page.getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBe("true");
      const next = address.read();
      next.set("thread", "chosen");
      address.write(next, "replace");
      expect(search.get("fixture")).toBe(
        new URL(href, "http://pe.local").searchParams.get("fixture"),
      );
      expect(search.get("thread")).toBe("chosen");
    } finally {
      cleanup();
      mount.dispose();
    }
  },
);
