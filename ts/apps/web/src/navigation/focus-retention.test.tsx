// @vitest-environment jsdom
import { useEffect } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { WorkOwner } from "@pe/kit/lang/work";
import { useNavigation } from "./state";
import { useLedgerList } from "./ledger";
import { LEDGER_PRESENTATIONS } from "./ledger-model";

const ports = vi.hoisted(() => ({ cut: null as unknown, call: vi.fn(), dirty: vi.fn() }));
vi.mock("#/host/resource-stream", () => ({
  shellReadings: () => ({ latest: () => ports.cut, subscribe: () => () => {} }),
  peReadings: { dirty: ports.dirty },
}));
vi.mock("#/host/pe-client", () => ({ peClient: { call: ports.call } }));
vi.mock("#/machine/use-machine", () => ({ useMachine: () => ({ reading: { state: "absent" } }) }));
vi.mock("./surface-host", () => ({ useSurfaceHost: () => ({ surface: "web" }) }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("blur-only focus refresh keeps navigation, ledger readiness, mounted context and the surface sweep idle", async () => {
  const snapshot = {
    observedAt: "2026-11-01T00:00:00Z",
    works: [],
    threads: [],
    observations: [],
    truncated: false,
  };
  ports.cut = {
    Work: { outcome: { kind: "success", value: snapshot } },
    Threads: { outcome: { kind: "success", value: { directory: [] } } },
    Runs: {
      outcome: {
        kind: "success",
        value: { rows: [], seen: {}, delivery: { tray: false, looking: [] } },
      },
    },
  };
  const mounted = vi.fn();
  const unmounted = vi.fn();
  let seen: ReturnType<typeof useNavigation> | undefined;
  function Body() {
    seen = useNavigation();
    const ledger = useLedgerList(LEDGER_PRESENTATIONS.home);
    useEffect(() => {
      mounted();
      return unmounted;
    }, []);
    return (
      <p data-testid="context" data-ledger-status={ledger.props.status}>
        Retained context
      </p>
    );
  }
  const root = createRootRoute({
    component: () => (
      <WorkOwner owner="surface">
        <Body />
      </WorkOwner>
    ),
  });
  const route = createRoute({ getParentRoute: () => root, path: "/pipe-systems" });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ["/pipe-systems"] }),
  });
  await router.load();
  const view = render(<RouterProvider router={router} />);
  await waitFor(() => expect(seen?.loading).toBe(false));
  const context = view.getByTestId("context");
  const visibility = vi.fn();
  document.addEventListener("visibilitychange", visibility);
  try {
    fireEvent.blur(window);
    fireEvent.focus(window);
    expect(ports.dirty).not.toHaveBeenCalled();
    expect(ports.call).not.toHaveBeenCalled();
    expect(seen?.loading).toBe(false); // Revalidation retains ready content, including its status.
    expect(seen?.snapshot).toEqual(snapshot);
    expect(view.getByTestId("context")).toBe(context);
    expect(context.getAttribute("data-ledger-status")).toBe("ready");
    expect(view.container.querySelector("[data-working]")).toBeNull();
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(unmounted).not.toHaveBeenCalled();
    expect(visibility).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("visibilitychange", visibility);
  }
});
