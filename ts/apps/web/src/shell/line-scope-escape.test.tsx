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

function FindHarness() {
  const { state } = useShellLine();
  const [picked, setPicked] = useState<string[]>([]);
  return (
    <div>
      {state.find ? (
        <section aria-label="Find">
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

test("Escape inside a multi-select ListPopup in Find closes only the popup, then the next Escape closes Find", async () => {
  const rootRoute = createRootRoute({
    component: () => (
      <ShellLineScope compact={false}>
        <FindHarness />
      </ShellLineScope>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);

  fireEvent.keyDown(window, { key: "k", ctrlKey: true, shiftKey: true });
  expect(screen.getByRole("region", { name: "Find" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Notify for" }));
  const list = await screen.findByRole("listbox", { name: "Notify for" });
  fireEvent.click(screen.getByText("Alpha"));
  // Multi-select keeps the popup open after a pick.
  expect(screen.getByRole("listbox", { name: "Notify for" })).toBeTruthy();

  // First Escape closes only the popup; Find remains open.
  fireEvent.keyDown(list, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("listbox", { name: "Notify for" })).toBeNull());
  expect(screen.getByRole("region", { name: "Find" })).toBeTruthy();

  // Second Escape (with no popup open) closes Find.
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("region", { name: "Find" })).toBeNull());
});

test("local Escape handler takes Escape before shell fallback even with no popovers open", async () => {
  let localHandled = 0;
  function LocalOnlyHarness() {
    const { state } = useShellLine();
    return (
      <div>
        {state.find ? (
          <section aria-label="Find">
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

  fireEvent.keyDown(window, { key: "k", ctrlKey: true, shiftKey: true });
  const input = screen.getByLabelText("Local editor");

  // Local handler takes Escape before the shell fallback; Find stays open.
  fireEvent.keyDown(input, { key: "Escape" });
  expect(localHandled).toBe(1);
  expect(screen.getByRole("region", { name: "Find" })).toBeTruthy();

  // Escape outside the local handler closes Find.
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("region", { name: "Find" })).toBeNull());
});

test("hover card outside Find does not block closing Find on Escape", async () => {
  function HoverOutsideHarness() {
    const { state } = useShellLine();
    return (
      <div>
        <div data-slot="hover-card-content">Background hover card outside Find</div>
        {state.find ? (
          <section aria-label="Find">
            <span>Find content</span>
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

  fireEvent.keyDown(window, { key: "k", ctrlKey: true, shiftKey: true });
  expect(screen.getByRole("region", { name: "Find" })).toBeTruthy();

  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("region", { name: "Find" })).toBeNull());
});
