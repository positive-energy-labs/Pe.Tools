// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import { useState } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { ShellLineScope, useShellLine } from "./line-scope";

afterEach(cleanup);

function PanelHarness() {
  const { state, openPanel } = useShellLine();
  const [picked, setPicked] = useState<string[]>([]);
  return (
    <div>
      <button type="button" onClick={() => openPanel("settings")}>
        Open Settings
      </button>
      {state.panel?.page === "settings" ? (
        <section aria-label="Settings panel">
          <ListPopup<{ id: string; label: string }>
            anchor="trigger"
            select="multi"
            aria-label="Notify for"
            triggerLabel="Notify for"
            trigger="Choose events"
            items={[
              { id: "a", label: "Alpha" },
              { id: "b", label: "Beta" },
            ]}
            keyOf={(item) => item.id}
            labelOf={(item) => item.label}
            selected={picked}
            row={(item) => ({ label: item.label })}
            empty="No items"
            onPick={(item) =>
              setPicked((prev) =>
                prev.includes(item.id) ? prev.filter((id) => id !== item.id) : [...prev, item.id],
              )
            }
          />
        </section>
      ) : null}
    </div>
  );
}

test("Escape inside a multi-select ListPopup in Settings closes only the popup, then the next Escape closes Settings", async () => {
  const rootRoute = createRootRoute({
    component: () => (
      <ShellLineScope compact={false}>
        <PanelHarness />
      </ShellLineScope>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);

  fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
  expect(screen.getByRole("region", { name: "Settings panel" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Notify for" }));
  const list = await screen.findByRole("listbox", { name: "Notify for" });
  fireEvent.click(screen.getByText("Alpha"));
  // Multi-select keeps the popup open after a pick.
  expect(screen.getByRole("listbox", { name: "Notify for" })).toBeTruthy();

  // First Escape closes only the popup; Settings remains open.
  fireEvent.keyDown(list, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("listbox", { name: "Notify for" })).toBeNull());
  expect(screen.getByRole("region", { name: "Settings panel" })).toBeTruthy();

  // Second Escape (with no popup open) closes Settings.
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("region", { name: "Settings panel" })).toBeNull());
});

test("local Escape handler takes Escape before shell fallback even with no popovers open (Item 10)", async () => {
  let localHandled = 0;
  function LocalOnlyHarness() {
    const { state, openPanel } = useShellLine();
    return (
      <div>
        <button type="button" onClick={() => openPanel("settings")}>
          Open Settings
        </button>
        {state.panel?.page === "settings" ? (
          <section aria-label="Settings panel" data-r4-panel="">
            <input
              aria-label="Local editor"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  localHandled += 1;
                  event.preventDefault();
                }
              }}
            />
          </section>
        ) : null}
      </div>
    );
  }

  const rootRoute = createRootRoute({
    component: () => (
      <ShellLineScope compact={false}>
        <LocalOnlyHarness />
      </ShellLineScope>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);

  fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
  const input = screen.getByLabelText("Local editor");

  // Local handler takes Escape before the shell fallback; Settings stays open.
  fireEvent.keyDown(input, { key: "Escape" });
  expect(localHandled).toBe(1);
  expect(screen.getByRole("region", { name: "Settings panel" })).toBeTruthy();

  // Escape outside the local handler closes Settings.
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("region", { name: "Settings panel" })).toBeNull());
});

test("hover card outside Settings does not block closing Settings on Escape (Item 10)", async () => {
  function HoverOutsideHarness() {
    const { state, openPanel } = useShellLine();
    return (
      <div>
        <button type="button" onClick={() => openPanel("settings")}>
          Open Settings
        </button>
        <div data-slot="hover-card-content">Background hover card outside Settings</div>
        {state.panel?.page === "settings" ? (
          <section aria-label="Settings panel" data-r4-panel="">
            <span>Settings content</span>
          </section>
        ) : null}
      </div>
    );
  }

  const rootRoute = createRootRoute({
    component: () => (
      <ShellLineScope compact={false}>
        <HoverOutsideHarness />
      </ShellLineScope>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);

  fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
  expect(screen.getByRole("region", { name: "Settings panel" })).toBeTruthy();

  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("region", { name: "Settings panel" })).toBeNull());
});
