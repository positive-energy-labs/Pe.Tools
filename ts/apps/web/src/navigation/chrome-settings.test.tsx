// @vitest-environment jsdom
/** The chrome Settings popover projects settings for the active typed route. */
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { ChromeSettings } from "./chrome-settings";
import { RouteControlsProvider } from "./route-controls";
import { ShellKernelRoot } from "#/shell/kernel-root";
import { shellTestPorts } from "#/shell/kernel-places.test-support";
import { SurfaceHostProvider } from "./surface-host";

vi.mock("./options", () => ({
  SettingsProjection: ({ subject }: { subject?: string }) => <p>{subject} registered settings</p>,
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("a primary route's settings section appears inside the Settings popover, and only there", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  const root = createRootRoute({
    component: () => (
      <SurfaceHostProvider>
        <ShellKernelRoot {...shellTestPorts}>
          <RouteControlsProvider>
            <ChromeSettings />
          </RouteControlsProvider>
        </ShellKernelRoot>
      </SurfaceHostProvider>
    ),
  });
  const ducts = createRoute({ getParentRoute: () => root, path: "duct-systems" });
  const router = createRouter({
    routeTree: root.addChildren([ducts]),
    history: createMemoryHistory({ initialEntries: ["/duct-systems"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  const section = await screen.findByText("duct-systems registered settings");
  expect(section.closest('[aria-label="Settings menu"]')).not.toBeNull();
});
