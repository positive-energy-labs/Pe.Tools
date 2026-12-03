// @vitest-environment jsdom
import {
  createRootRoute,
  createRouter,
  RouterProvider,
  type RouterHistory,
  useRouterState,
} from "@tanstack/react-router";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { placesFileSchema, type Place } from "@pe/agent-contracts";
import { compareBasis } from "@pe/runtime/basis";
import { createShellState } from "../../../host/src/shell-state";
import { shellReadings } from "#/host/resource-stream";
import { peClient } from "#/host/pe-client";
import { SurfaceHostProvider } from "#/navigation/surface-host";
import { captureVisit, searchCodec } from "#/route/address-transport";
import { ShellKernelRoot, ShellNavigation, useShellNavigation } from "./kernel-root";
import {
  createMemoryEntryHistory,
  createRouterEntryHistory,
} from "@pe/web-kernel/shell/browser-address";
import type { Landing } from "./places-navigation";

const tab: Place = {
  id: "00000000-0000-4000-8000-000000000001",
  route: "versions",
  document: null,
  work: null,
  fields: {},
  at: "2026-11-25T00:00:00Z",
};
const other: Place = {
  ...tab,
  id: "00000000-0000-4000-8000-000000000002",
  route: "families",
};
const owner = (places: Place[]) =>
  createShellState({
    incarnation: 1,
    initial: {
      places: { places },
      selected: null,
      seen: {},
      replies: {},
      lineage: {},
    },
    persist() {},
  });
const familiesHref = "/families?place=" + other.id;
type Host = ReturnType<typeof owner>;
const saved = (host: Host) => {
  const frame = host.read().Places.outcome;
  return placesFileSchema.parse(frame.kind === "success" && frame.value).places;
};

/** One window; `log` records every commit a sibling of the shell drew and every settled landing. */
function mountWindow(host: Host, entry: string | RouterHistory, tray = false) {
  let hold = false;
  const held: (() => void)[] = [];
  const readings = shellReadings({
    subscribe: (_request, accept) =>
      host.subscribe((value) => {
        const deliver = () => accept({ kind: "snapshot", key: "shell", value });
        if (hold) held.push(deliver);
        else deliver();
      }),
    dirty() {},
  });
  const log: string[] = [];
  let nav: ReturnType<typeof useShellNavigation>;
  /** Reads the location and the Places as the desk does. The first commit to draw a new picture
   *  also queues a task: the browser paints that commit only between tasks. */
  function Sibling() {
    nav = useShellNavigation();
    const href = useRouterState({ select: (state) => state.location.href });
    const picture = `${href} [${nav!.tabs.map(({ id }) => id.slice(-1)).join(",")}]`;
    useLayoutEffect(() => {
      log.push(`commit ${picture}`);
      setTimeout(() => log.push(`painted ${picture}`));
    }, [picture]);
    return null;
  }
  const navigation = (
    <ShellNavigation>
      <Sibling />
    </ShellNavigation>
  );
  const routeTree = createRootRoute({
    component: () => (
      <ShellKernelRoot
        readings={readings}
        sendPlace={async (intent) => {
          const result = host.act(intent);
          if (result.kind === "held") throw Error("Unexpected held Place act");
          return result;
        }}
      >
        {tray ? <SurfaceHostProvider>{navigation}</SurfaceHostProvider> : navigation}
      </ShellKernelRoot>
    ),
  });
  const history =
    typeof entry === "string" ? createMemoryEntryHistory({ initialEntries: [entry] }) : entry;
  const router = createRouter({ routeTree, history, ...searchCodec });
  render(<RouterProvider router={router} />);
  const settle = (landing: Promise<Landing>) =>
    landing.then((landed) => {
      log.push(`settled ${landed.kind === "landed" ? landed.href : landed.reason}`);
      return landed;
    });
  return {
    log,
    router,
    visit: () => captureVisit(history),
    read: () => nav!,
    settle,
    hold: () => {
      hold = true;
    },
    resume: () => {
      hold = false;
      for (const deliver of held.splice(0)) deliver();
    },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

test.each(["while the tray shows Settings", "while the tray restores its last URL"])(
  "closing Settings in the full window settles in one tray replace %s",
  async (scenario) => {
    const settings = { ...tab, route: "settings" };
    const href = `/settings?place=${settings.id}&shell=tray`;
    const host = owner([settings, other]);
    const full = mountWindow(host, `/settings?place=${settings.id}`);
    await waitFor(() => expect(full.read().ready).toBe(true));
    const posted = vi.fn();
    vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
    vi.stubGlobal("chrome", { webview: Object.assign(new EventTarget(), { postMessage: posted }) });
    vi.spyOn(peClient, "call").mockRejectedValue(Error("Fixture has no native session"));
    window.history.replaceState({}, "", href);
    const history = createRouterEntryHistory();
    const tray = mountWindow(host, history, true);
    await waitFor(() => expect(tray.read().ready).toBe(true));
    const replace = vi.spyOn(window.history, "replaceState");
    try {
      const restoring = scenario === "while the tray restores its last URL";
      if (restoring) tray.hold();
      let closing!: Promise<Landing>;
      await act(async () => {
        closing = full.read().close(settings);
      });
      expect(await closing).toMatchObject({ kind: "landed", href: familiesHref });
      if (restoring) {
        expect(history.location.href).toBe(href);
        await act(async () => {
          // The tray learns of the close as the browser lands on a nonlocal entry.
          history.push(familiesHref + "&shell=tray", {}, { ignoreBlocker: true });
          tray.resume();
        });
      }
      await waitFor(() => expect(history.location.href).toBe("/pea?shell=tray"));
      expect(replace.mock.calls.map(([, , url]) => url)).toEqual(["/pea?shell=tray"]);
      const handoffs = posted.mock.calls.filter(
        ([payload]) => JSON.parse(payload).type === "open-window",
      );
      expect(handoffs).toHaveLength(restoring ? 1 : 0);
    } finally {
      replace.mockRestore();
      cleanup();
      history.destroy();
    }
  },
);

test("a verb settles in the commit whose sibling layout effect first reads its address", async () => {
  const window = mountWindow(owner([tab, other]), "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  window.log.length = 0;
  let landing!: Landing;
  await act(async () => {
    landing = await window.settle(window.read().select(window.visit(), other));
  });
  expect(landing).toMatchObject({ kind: "landed", href: familiesHref });
  await waitFor(() => expect(window.log).toContain(`painted ${familiesHref} [1,2]`));
  // The sibling drew the address, the verb settled, and only then could that commit paint.
  expect(
    window.log.filter(
      (line) => line.endsWith(`${familiesHref} [1,2]`) || line.startsWith("settled"),
    ),
  ).toEqual([
    `commit ${familiesHref} [1,2]`,
    `settled ${familiesHref}`,
    `painted ${familiesHref} [1,2]`,
  ]);
});

test("close settles only once the Places basis it was acknowledged at has committed", async () => {
  const host = owner([tab, other]);
  const window = mountWindow(host, "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  window.hold();
  let closing!: Promise<Landing>;
  await act(async () => {
    closing = window.settle(window.read().close(tab));
  });
  expect(saved(host)).toEqual([other]);
  expect(window.log.some((line) => line.startsWith("settled"))).toBe(false);
  window.log.length = 0;
  await act(async () => window.resume());
  const landing = await closing;
  expect(landing.kind).toBe("landed");
  const receipt = host.read().Places.basis;
  expect(landing.kind === "landed" && compareBasis(landing.places!, receipt)).toBe(0);
  await waitFor(() => expect(window.log).toContain("painted /pea [2]"));
  expect(
    window.log.filter((line) => line.endsWith("/pea [2]") || line.startsWith("settled")),
  ).toEqual(["commit /pea [2]", "settled /pea", "painted /pea [2]"]);
});

test.each(["back", "forward", "reload"] as const)(
  "a closed Page reached by %s is replaced in place",
  async (arrival) => {
    const page = {
      ...tab,
      id: "00000000-0000-4000-8000-000000000003",
      route: "page",
    };
    const host = owner(arrival === "reload" ? [page] : [tab, other, page]);
    const closed = `/page?place=${page.id}&thread=T`;
    const from = "/pea?thread=earlier";
    const later = "/pea?thread=later";
    window.history.replaceState({ __TSR_index: 0 }, "", from);
    window.history.pushState({ __TSR_index: 1 }, "", closed);
    const original = createRouterEntryHistory();
    const closedEntry = window.history.state.peRouterEntry;
    if (arrival === "reload") original.destroy();
    else original.push(later, {}, { ignoreBlocker: true });
    if (arrival === "forward") {
      window.history.go(-2);
      await waitFor(() => expect(original.location.href).toBe(from));
    }

    expect(host.act({ kind: "close-place", reads: {}, id: page.id }).kind).toBe("place-closed");
    const history = arrival === "reload" ? createRouterEntryHistory() : original;
    const length = window.history.length;
    const moved = vi.fn();
    const watch = new AbortController();
    window.addEventListener("popstate", moved, { signal: watch.signal });
    try {
      const shell = mountWindow(host, history);
      await waitFor(() => expect(shell.read().ready).toBe(true));
      if (arrival !== "reload") await act(() => window.history[arrival]());
      const fallback = arrival === "reload" ? "/pea?thread=T" : `${familiesHref}&thread=T`;
      await waitFor(() => expect(history.location.href).toBe(fallback));
      expect(window.location.pathname + window.location.search).toBe(fallback);
      expect(window.history.state.peRouterEntry).toEqual(closedEntry);
      expect(window.history.length).toBe(length);
      expect(moved).toHaveBeenCalledTimes(arrival === "reload" ? 0 : 1);
      if (arrival !== "reload") {
        await act(() => window.history.forward());
        await waitFor(() => expect(history.location.href).toBe(later));
        await act(() => window.history.back());
        await waitFor(() => expect(history.location.href).toBe(fallback));
        expect(moved).toHaveBeenCalledTimes(3);
      }
    } finally {
      cleanup();
      watch.abort();
      history.destroy();
    }
  },
);

test("two drawn selections each settle at their own address", async () => {
  const window = mountWindow(owner([tab, other]), "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  let first!: Promise<Landing>;
  let second!: Promise<Landing>;
  await act(async () => {
    first = window.read().select(window.visit(), tab);
  });
  expect(await first).toMatchObject({ kind: "landed", href: "/versions?place=" + tab.id });
  await act(async () => {
    second = window.read().select(window.visit(), other);
  });
  expect(await second).toMatchObject({ kind: "landed", href: familiesHref });
});

test("an earlier selection settles superseded when a later address draws first", async () => {
  const window = mountWindow(owner([tab, other]), "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  // Hold back the first router commit so only the second address can draw.
  const commit = vi.spyOn(window.router, "commitLocation").mockResolvedValueOnce(undefined);
  try {
    let first!: Promise<Landing>;
    let second!: Promise<Landing>;
    await act(async () => {
      first = window.read().select(window.visit(), tab);
      await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    });
    await act(async () => {
      second = window.read().select(window.visit(), other);
    });
    expect(await first).toEqual({ kind: "stayed", reason: "superseded" });
    expect(await second).toMatchObject({ kind: "landed", href: familiesHref });
  } finally {
    commit.mockRestore();
  }
});

test("a second click retires the first selection before either address can draw", async () => {
  const window = mountWindow(owner([tab, other]), "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  let first!: Promise<Landing>;
  let second!: Promise<Landing>;
  await act(async () => {
    first = window.read().select(window.visit(), tab);
    second = window.read().select(window.visit(), other);
  });
  expect(await first).toEqual({ kind: "stayed", reason: "superseded" });
  expect(await second).toMatchObject({ kind: "landed", href: familiesHref });
});

test("an address already drawn resolves unchanged at once", async () => {
  const window = mountWindow(owner([tab, other]), "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  await act(async () => void (await window.read().select(window.visit(), other)));
  await act(async () => {
    expect(await window.read().select(window.visit(), other)).toEqual({
      kind: "stayed",
      reason: "unchanged",
    });
  });
});
