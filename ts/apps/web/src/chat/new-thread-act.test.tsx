import { patched, withView } from "#/shell/typed-address";
// @vitest-environment jsdom
/**
 * New thread, a link in Threads' head slot that reveals Chat, through the route chrome that turns
 * the declaration into an anchor: from the open pane's head and from the folded rail, by pointer and
 * by keyboard, it clears the thread from the address and brings Chat into view, even when the person
 * folded Chat themselves.
 */
import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { workFingerprintSchema } from "@pe/agent-contracts";
import { module as chat } from "./route";
import "./chat-drawing";
import { mountTypedRoute } from "../shell/typed-mount";
import { TypedChrome } from "#/frame/chrome";
import { StandaloneBand } from "../shell/band.test-support";
import { dockChatAddress } from "#/workbench/hosted-route";
import { PaneActionSlots } from "../shell/contributions";
import { SURFACE_SHELLS, type AppSurface } from "@pe/agent-contracts";

const host = vi.hoisted((): { surface: AppSurface } => ({ surface: "web" }));
vi.mock("#/navigation/surface-host", async (original) => ({
  ...(await original<typeof import("#/navigation/surface-host")>()),
  useSurfaceHost: () => ({
    surface: host.surface,
    shell: SURFACE_SHELLS[host.surface],
    overlay: false,
    titlebarArea: null,
    native: false,
    pinned: false,
    setPinned() {},
    hidePanel() {},
    nativeHistory: null,
    navigateNativeHistory() {},
    openFullWindow: () => false,
    navigationRefusal: null,
  }),
}));

let href = "/pumps?fixture=navigation&thread=office";

beforeEach(() => {
  // The frame remembers the last focus module-wide and restores it after a re-arrangement; a prior
  // test's press inside Threads would otherwise refocus Threads and keep it open. Forget it.
  const sink = document.body.appendChild(document.createElement("input"));
  sink.focus();
  sink.remove();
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
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("Fixture must not contact the host");
    }),
  );
  // A narrow Pea: the chat at its floor, Threads folded beside it.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 480, 800),
  );
});
afterEach(() => {
  host.surface = "web";
  href = "/pumps?fixture=navigation&thread=office";
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

async function mount() {
  let search = new URL(href, "http://pe.local").searchParams;
  const address = dockChatAddress(
    withTestHistory({
      read: () => search,
      patch: (fields) => {
        const next = patched(search, fields);
        search = next;
      },
      view: (view) => {
        const next = withView(search, view);
        search = next;
      },
      subscribe: () => () => {},
    }),
  );
  const routeMount = mountTypedRoute(
    chat,
    {
      admission: testAdmission,
      address,
      fixture: address.read().get("fixture"),
      target: { kind: "host" },
      work: { address: null },
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
  );
  function Panel() {
    useSyncExternalStore(routeMount.subscribe, routeMount.revision, routeMount.revision);
    return (
      <StandaloneBand>
        <PaneActionSlots>
          <TypedChrome mount={routeMount} />
        </PaneActionSlots>
      </StandaloneBand>
    );
  }
  const router = createRouter({
    routeTree: createRootRoute({ component: Panel }),
    history: createMemoryHistory({ initialEntries: [href] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(screen.getByRole("region", { name: "Chat" })).toBeTruthy(), {
    timeout: 5000,
  });
  return { router, dispose: () => routeMount.dispose() };
}

const chatHidden = () =>
  !!screen.getByRole("region", { name: "Chat", hidden: true }).closest(".hidden");
const newThread = (where: HTMLElement) => within(where).getByRole("link", { name: "New thread" });
const lip = () =>
  screen
    .getByRole("button", { name: /expand threads/i })
    .closest<HTMLElement>("[data-slot=pane-lip]")!;

const threadOf = (router: Awaited<ReturnType<typeof mount>>["router"]) =>
  (router.state.location.search as { thread?: string }).thread;

async function expectNewThread(router: Awaited<ReturnType<typeof mount>>["router"]) {
  await waitFor(() => expect(threadOf(router)).toBeUndefined());
  expect(router.state.location.state.peaCompose).toBe(true);
  expect(chatHidden(), "Chat is in view").toBe(false);
}

test.each(["pointer", "keyboard"] as const)(
  "New thread from the open Threads pane's head, by %s, clears the thread and reveals Chat",
  async (input) => {
    const { router, dispose } = await mount();
    try {
      expect(threadOf(router)).toBe("office");
      fireEvent.click(screen.getByRole("button", { name: /expand threads/i }));
      expect(chatHidden(), "Chat folds while Threads is open in a narrow Pea").toBe(true);
      const head = screen
        .getByRole("region", { name: "Threads" })
        .querySelector<HTMLElement>("[data-slot=pane-header]")!;
      const press = newThread(head);
      if (input === "pointer") fireEvent.click(press);
      else {
        press.focus();
        await userEvent.setup().keyboard("{Enter}");
      }
      await expectNewThread(router);
    } finally {
      dispose();
    }
  },
);

test.each(["pointer", "keyboard"] as const)(
  "New thread from the folded Threads rail, by %s, clears the thread and keeps Chat in view",
  async (input) => {
    const { router, dispose } = await mount();
    try {
      expect(chatHidden(), "a fresh narrow Pea shows Chat").toBe(false);
      const press = newThread(lip());
      if (input === "pointer") fireEvent.click(press);
      else {
        // A link answers Enter, never Space: that is the anchor's native contract.
        press.focus();
        await userEvent.setup().keyboard("{Enter}");
      }
      await expectNewThread(router);
    } finally {
      dispose();
    }
  },
);

test("New thread is an anchor to the address a plain press goes to", async () => {
  const { router, dispose } = await mount();
  try {
    const link = newThread(lip());
    expect(link.tagName).toBe("A");
    const href = link.getAttribute("href")!;
    const address = new URL(href, "http://pe.local");
    expect(address.searchParams.get("thread"), "a new thread names none").toBeNull();
    expect(address.searchParams.get("fixture")).toBe("navigation");
    fireEvent.click(link);
    await expectNewThread(router);
    expect(router.state.location.href).toBe(href);
  } finally {
    dispose();
  }
});

test("New thread reveals Chat the person folded, and touches no other fold", async () => {
  // A wide Pea: Threads and Chat side by side, until the person folds Chat.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 900, 800),
  );
  const { router, dispose } = await mount();
  try {
    expect(chatHidden(), "a wide Pea shows Chat").toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /fold chat/i }));
    expect(chatHidden(), "the person folded Chat").toBe(true);
    fireEvent.click(newThread(screen.getByRole("region", { name: "Threads" })));
    await expectNewThread(router);
    expect(screen.getByRole("region", { name: "Threads" }), "Threads stays open").toBeTruthy();
  } finally {
    dispose();
  }
});

test("the tray's idle window has one way to start a thread: Threads' New thread", async () => {
  host.surface = "tray";
  href = "/?fixture=navigation";
  window.history.replaceState({}, "", href);
  const { router, dispose } = await mount();
  try {
    await waitFor(() => expect(screen.getByLabelText("Activity")).toBeTruthy());
    const name = /new (pea )?thread/i;
    const starts = [
      ...screen.queryAllByRole("button", { name }),
      ...screen.queryAllByRole("link", { name }),
    ];
    expect(starts.map((press) => press.getAttribute("aria-label"))).toEqual(["New thread"]);
    fireEvent.click(starts[0]!);
    await waitFor(() => expect(router.state.location.state.peaCompose).toBe(true));
    expect(screen.queryByLabelText("Activity"), "composing replaces the register").toBeNull();
  } finally {
    dispose();
  }
});
