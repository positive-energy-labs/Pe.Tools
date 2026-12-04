// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { routeAddress } from "@pe/agent-contracts";
import { oneName } from "@pe/web-kernel/route/typed-route";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterContextProvider,
  RouterProvider,
} from "@tanstack/react-router";
import { createMemoryEntryHistory } from "@pe/web-kernel/shell/browser-address";
import { peClient } from "#/host/pe-client";
import { SurfaceHostProvider, useSurfaceHost } from "./surface-host";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("A Page's Place hydrates and learns its pane surface from the Host record", async () => {
  function Shell() {
    return <output>{useSurfaceHost().surface}</output>;
  }
  const root = createRootRoute();
  const place = createRoute({ getParentRoute: () => root, path: "page" });
  const href = routeAddress("page").link(
    { page: oneName("toolbar-journey--mine"), query: {} },
    { target: "project:mine" },
  );
  const router = createRouter({
    routeTree: root.addChildren([place]),
    history: createMemoryEntryHistory({ initialEntries: [href] }),
  });
  await router.load();
  const page = (
    <RouterContextProvider router={router}>
      <SurfaceHostProvider>
        <Shell />
      </SurfaceHostProvider>
    </RouterContextProvider>
  );
  const container = document.createElement("div");
  vi.stubGlobal("window", undefined);
  try {
    container.innerHTML = renderToString(page);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(container.textContent).toBe("web");
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
  const postMessage = vi.fn();
  const webview = Object.assign(new EventTarget(), { postMessage });
  vi.stubGlobal("chrome", { webview });
  const view = {
    registrationId: "c42c4e1d-1655-4425-b816-0ead6b133154",
    surface: "revit-pane",
    session: "S",
  } as const;
  const read = Promise.withResolvers<typeof view>();
  const call = vi.spyOn(peClient, "call").mockImplementation(() => read.promise);
  const recoverable = vi.fn();
  let hydrated: ReturnType<typeof hydrateRoot> | undefined;
  try {
    await act(async () => {
      hydrated = hydrateRoot(container, page, { onRecoverableError: recoverable });
    });
    expect(recoverable).not.toHaveBeenCalled();
    expect(container.textContent).toBe("web");
    expect(call).toHaveBeenCalledWith("page.native-view.read", {});
    await act(async () => read.resolve(view));
    expect(container.textContent).toBe("revit-pane");
  } finally {
    await act(async () => hydrated?.unmount());
  }
});

test("the tray adapter keeps Pea local and hands router, ordinary-anchor and native navigation to Families off without replacing the tray", async () => {
  let message: ((event: { data: unknown }) => void) | undefined;
  const posted = vi.fn();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal("chrome", {
    webview: {
      postMessage: posted,
      addEventListener: (_event: string, listener: typeof message) => {
        message = listener;
      },
      removeEventListener: () => {},
    },
  });
  const root = createRootRoute({
    validateSearch: (search) => ({ shell: search.shell }),
    component: () => (
      <SurfaceHostProvider>
        <a href="/families?thread=chosen#parameter">Families link</a>
        <Outlet />
      </SurfaceHostProvider>
    ),
  });
  const routes = ["/", "pea", "families"].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => <p>{path} body</p> }),
  );
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryEntryHistory({ initialEntries: ["/?shell=tray"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
  await screen.findByText("/ body");
  await act(() =>
    router.navigate({ to: "/$route", params: { route: "pea" }, search: { shell: "tray" } }),
  );
  await screen.findByText("pea body");
  const handed = () =>
    posted.mock.calls
      .map(([value]) => JSON.parse(value))
      .filter((value) => value.type === "open-window");
  expect(handed()).toHaveLength(0);
  fireEvent.click(screen.getByRole("link", { name: "Families link" }));
  await waitFor(() => expect(handed()).toHaveLength(1));
  expect(handed()[0].url).toBe(
    new URL("/families?thread=chosen#parameter", window.location.origin).href,
  );
  expect(router.state.location.pathname).toBe("/pea");
  act(() => {
    void router.navigate({ href: "/families?shell=tray" });
  });
  await waitFor(() => expect(handed()).toHaveLength(2));
  expect(router.state.location.pathname).toBe("/pea");
  act(() =>
    message?.({
      data: {
        type: "navigation-request",
        url: new URL("/families?shell=tray#native", window.location.origin).href,
      },
    }),
  );
  await waitFor(() => expect(handed()).toHaveLength(3));
  expect(handed()[2].url).toBe(new URL("/families#native", window.location.origin).href);
  expect(router.state.location.pathname).toBe("/pea");
});
