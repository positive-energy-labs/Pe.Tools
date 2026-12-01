// @vitest-environment jsdom
/**
 * A verb in a pane slot, through the route chrome: drawn under its declared label in the open
 * pane's foot and on the folded rail, and one press, by pointer or by keyboard, runs it. A link that
 * reveals nothing moves the address and leaves every pane as it was; New thread, a link that
 * reveals Chat, is new-thread-act.test.tsx's.
 */
import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import { useSyncExternalStore } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { z } from "zod";
import { Filter } from "lucide-react";
import { workFingerprintSchema } from "@pe/agent-contracts";
import { handle } from "@pe/agent-contracts/handle";
import { field } from "@pe/agent-contracts/route";
import { route, scrollBody } from "@pe/web-kernel/route";
import { TypedChrome } from "#/frame/chrome";
import { mountTypedRoute } from "#/shell/typed-mount";
import { module as ops } from "../ops/route";

const probe = route({
  key: "slot-probe",
  name: "Slot probe",
  needs: "browser",
  directory: ops.data.directory,
  fields: { note: field(z.string(), "", "query") },
  verbs: { read: { handle: handle("families.read"), label: "Read families" } },
  panes: {
    list: {
      column: "start",
      width: 300,
      minWidth: 240,
      title: "List",
      purpose: "Choose one",
      slots: {
        head: [{ label: "Note it", icon: Filter, to: { to: ".", search: { note: "narrowed" } } }],
        foot: ["read"],
      },
      body: "scroll",
      draw: () => scrollBody(null),
    },
    main: {
      minWidth: 400,
      title: "Main",
      purpose: "Read it",
      body: "scroll",
      draw: () => scrollBody(null),
    },
  },
});

let width = 1200;
beforeEach(() => {
  // The frame remembers the last focus module-wide (focus.ts); forget a prior test's press.
  const sink = document.body.appendChild(document.createElement("input"));
  sink.focus();
  sink.remove();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, width, 800),
  );
});
afterEach(() => {
  width = 1200;
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount() {
  const mounted = mountTypedRoute(
    probe,
    {
      admission: testAdmission,
      address: withTestHistory(),
      fixture: null,
      target: { kind: "host" },
      work: { address: null },
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
  );
  const run = vi.fn(async () => undefined);
  const verb = mounted.verb.bind(mounted);
  mounted.verb = (id) => {
    const handle = verb(id);
    return id === "read" && "run" in handle ? Object.assign(handle, { run }) : handle;
  };
  function Chrome() {
    useSyncExternalStore(mounted.subscribe, mounted.revision, mounted.revision);
    return <TypedChrome mount={mounted} />;
  }
  const router = createRouter({
    routeTree: createRootRoute({ component: Chrome }),
    history: createMemoryHistory({ initialEntries: ["/slot-probe"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(screen.getByRole("region", { name: "Main" })).toBeTruthy());
  return { run, router, dispose: () => mounted.dispose() };
}

const press = async (button: HTMLElement, input: "pointer" | "keyboard") => {
  if (input === "pointer") return fireEvent.click(button);
  button.focus();
  await userEvent.setup().keyboard("{Enter}");
};

test.each(["pointer", "keyboard"] as const)(
  "a slot verb at the open pane's foot runs once, by %s",
  async (input) => {
    const { run, dispose } = await mount();
    try {
      const foot = screen
        .getByRole("region", { name: "List" })
        .querySelector<HTMLElement>("[data-slot=pane-slot][data-at=foot]")!;
      await press(within(foot).getByRole("button", { name: "Read families" }), input);
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    } finally {
      dispose();
    }
  },
);

test.each(["pointer", "keyboard"] as const)(
  "a slot verb on the folded rail runs once, by %s",
  async (input) => {
    width = 480;
    const { run, dispose } = await mount();
    try {
      const lip = screen
        .getByRole("button", { name: /expand list/i })
        .closest<HTMLElement>("[data-slot=pane-lip]")!;
      await press(within(lip).getByRole("button", { name: "Read families" }), input);
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    } finally {
      dispose();
    }
  },
);

const shown = (name: string) => {
  const region = screen.queryByRole("region", { name, hidden: true });
  return !!region && !region.closest(".hidden");
};

test("a link that reveals no pane moves the address and leaves every pane as it was", async () => {
  width = 480;
  const { router, dispose } = await mount();
  try {
    fireEvent.click(screen.getByRole("button", { name: /expand list/i }));
    const list = screen.getByRole("region", { name: "List" });
    expect(shown("Main"), "Main yields to List").toBe(false);
    const link = within(list).getByRole("link", { name: "Note it" });
    expect(new URL(link.getAttribute("href")!, "http://pe.local").searchParams.get("note")).toBe(
      "narrowed",
    );
    fireEvent.click(link);
    await waitFor(() =>
      expect((router.state.location.search as { note?: string }).note).toBe("narrowed"),
    );
    expect(shown("List"), "List stays open").toBe(true);
    expect(shown("Main"), "Main stays folded").toBe(false);
  } finally {
    dispose();
  }
});
