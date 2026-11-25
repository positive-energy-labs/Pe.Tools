// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { SurfaceHostProvider } from "#/navigation/surface-host";
import { LineShell } from "./line-slots";
import { TrayChrome } from "#/navigation/window-chrome";

const feedback = vi.hoisted(() => vi.fn());
vi.mock("#/components/feedback-picker", () => ({ startFeedback: feedback }));
vi.mock("#/navigation/notice-feed", () => ({ useShellCut: () => null }));

beforeEach(() => {
  feedback.mockReset();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.querySelector('meta[name="theme-color"]')?.remove();
});

async function mount(entry = "/") {
  const root = createRootRoute({
    validateSearch: (search: Record<string, unknown>) => ({
      shell: search.shell === "tray" ? ("tray" as const) : undefined,
    }),
    component: () => (
      <SurfaceHostProvider>
        <TrayChrome />
        <LineShell>
          <span>Sentence words</span>
        </LineShell>
      </SurfaceHostProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren(
      ["/", "/settings", "/pea"].map((path) => createRoute({ getParentRoute: () => root, path })),
    ),
    history: createMemoryHistory({ initialEntries: [entry] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
  await screen.findByRole("navigation", { name: "Where this window works" });
  return router;
}

test("the tray chrome pins, hands off and hides through WebView messages", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("chrome", {
    webview: { postMessage, addEventListener() {}, removeEventListener() {} },
  });
  await mount("/settings?shell=tray");
  fireEvent.click(screen.getByRole("button", { name: "Pin panel" }));
  fireEvent.click(screen.getByRole("button", { name: "Open in window" }));
  fireEvent.click(screen.getByRole("button", { name: "Hide panel" }));
  expect(postMessage.mock.calls.map(([message]) => JSON.parse(message).type)).toEqual(
    expect.arrayContaining(["panel-pin", "open-window", "panel-hide"]),
  );
});

test("Window Controls Overlay reserves a caption only with usable geometry", async () => {
  const overlay = new EventTarget();
  const area = Object.assign(overlay, {
    visible: true,
    getTitlebarAreaRect: () => new DOMRect(44, 0, 640, 32),
  });
  Object.defineProperty(navigator, "windowControlsOverlay", { value: area, configurable: true });
  try {
    await mount();
    const caption = screen.getByRole("navigation");
    await waitFor(() => expect(caption.dataset.overlay).toBe("true"));
    act(() => {
      area.visible = false;
      area.dispatchEvent(new Event("geometrychange"));
    });
    expect(caption.dataset.overlay).toBe("false");
  } finally {
    Reflect.deleteProperty(navigator, "windowControlsOverlay");
  }
});

test("the shell colour reaches browser theme metadata after a theme change", async () => {
  const primer = document.createElement("style");
  primer.textContent =
    "[data-line-shell] { background-color: rgb(255, 255, 255) } .dark [data-line-shell] { background-color: rgb(32, 32, 32) }";
  document.head.append(primer);
  try {
    await mount();
    const color = () =>
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content;
    await waitFor(() => expect(color()).toBe("rgb(255, 255, 255)"));
    document.documentElement.classList.add("dark");
    await waitFor(() => expect(color()).toBe("rgb(32, 32, 32)"));
  } finally {
    document.documentElement.classList.remove("dark");
    primer.remove();
  }
});

test("launchQueue admits a local route and refuses a foreign origin", async () => {
  let consume: (params: { targetURL: string }) => void = () => {};
  vi.stubGlobal("launchQueue", {
    setConsumer: (fn: typeof consume) => {
      consume = fn;
    },
  });
  const router = await mount();
  await act(() => consume({ targetURL: "https://example.com/settings" }));
  expect(router.state.location.pathname).toBe("/");
  await screen.findByText(/The launch destination/);
  await act(() => consume({ targetURL: window.location.origin + "/settings" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/settings"));
});

test("the sentence chrome walks router Back and Forward", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(display-mode: standalone)",
    addEventListener() {},
    removeEventListener() {},
  }));
  const router = await mount();
  await act(() => router.history.push("/settings"));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  fireEvent.click(screen.getByRole("button", { name: "Forward" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/settings"));
});

test("the document title follows the current route", async () => {
  const router = await mount();
  expect(document.title).toMatch(/ \/ Tools$/);
  await act(() => router.history.push("/settings"));
  expect(document.title).toMatch(/ \/ Settings$/);
});

test("the feedback chord reaches the feedback owner from the sentence", async () => {
  await mount();
  fireEvent.keyDown(document.body, { key: ".", code: "Period", ctrlKey: true, shiftKey: true });
  expect(feedback).toHaveBeenCalledOnce();
});
