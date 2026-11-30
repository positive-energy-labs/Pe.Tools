// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { routeAddress } from "@pe/agent-contracts";
import { oneName } from "@pe/web-kernel/route/typed-route";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterContextProvider,
  RouterProvider,
} from "@tanstack/react-router";
import { SurfaceHostProvider, useSurfaceHost } from "./surface-host";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("Bind hydrates with the browser shell until the native host confirms the mounted Page", async () => {
  function Shell() {
    return <output>{useSurfaceHost().surface}</output>;
  }
  const root = createRootRoute();
  const bind = createRoute({ getParentRoute: () => root, path: "bind" });
  const href = routeAddress("bind").link({
    page: oneName("toolbar-journey--mine"),
    view: true,
    query: { target: "project:mine", session: "session-mine" },
  });
  const router = createRouter({
    routeTree: root.addChildren([bind]),
    history: createMemoryHistory({ initialEntries: [href] }),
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
  const recoverable = vi.fn();
  let hydrated: ReturnType<typeof hydrateRoot> | undefined;
  try {
    await act(async () => {
      hydrated = hydrateRoot(container, page, { onRecoverableError: recoverable });
    });
    expect(recoverable).not.toHaveBeenCalled();
    const confirm = () =>
      webview.dispatchEvent(
        new MessageEvent("message", { data: { kind: "pe.pane-frame", proof: "signed" } }),
      );
    await act(async () => confirm());
    expect(container.textContent).toBe("web");
    const frame = document.createElement("iframe");
    frame.dataset.pageViewer = "";
    frame.src = "/pages/toolbar-journey--mine/?target=project%3Amine&session=session-mine";
    document.body.append(frame);
    try {
      const doc = frame.contentDocument!;
      doc.open();
      doc.write(
        '<head><meta name="pe-native-view" data-surface="revit-pane" content="signed"></head>',
      );
      doc.close();
      await waitFor(() => expect(doc.readyState).toBe("complete"));
      vi.spyOn(doc, "readyState", "get").mockReturnValueOnce("loading");
      frame.dispatchEvent(new Event("load"));
      expect(postMessage).not.toHaveBeenCalledWith({ kind: "pe.pane-frame", proof: "signed" });
      frame.dispatchEvent(new Event("load"));
      expect(postMessage).toHaveBeenCalledWith({ kind: "pe.pane-frame", proof: "signed" });
      await act(async () => confirm());
      expect(container.textContent).toBe("revit-pane");
      const focus = (origin: string, source: Window | null, proof = "signed") =>
        window.dispatchEvent(
          new MessageEvent("message", { data: { kind: "pe.focus-return", proof }, origin, source }),
        );
      postMessage.mockClear();
      focus("https://elsewhere.example", frame.contentWindow);
      focus(location.origin, window);
      focus(location.origin, frame.contentWindow, "stale");
      expect(postMessage).not.toHaveBeenCalled();
      focus(location.origin, frame.contentWindow);
      expect(postMessage).toHaveBeenCalledWith({ kind: "pe.focus-return", proof: "signed" });
      frame.hidden = true;
      postMessage.mockClear();
      focus(location.origin, frame.contentWindow);
      expect(postMessage).not.toHaveBeenCalled();
    } finally {
      frame.remove();
    }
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
    history: createMemoryHistory({ initialEntries: ["/?shell=tray"] }),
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
