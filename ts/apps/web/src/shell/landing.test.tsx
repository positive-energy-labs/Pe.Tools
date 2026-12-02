// @vitest-environment jsdom
import {
  createRootRoute,
  createRouter,
  RouterProvider,
  useRouterState,
} from "@tanstack/react-router";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { placesFileSchema, type Place } from "@pe/agent-contracts";
import { compareBasis } from "@pe/runtime/basis";
import { createShellState } from "../../../host/src/shell-state";
import { shellReadings } from "#/host/resource-stream";
import { captureVisit, searchCodec } from "#/route/address-transport";
import { ShellKernelRoot, ShellNavigation, useShellNavigation } from "./kernel-root";
import { createMemoryEntryHistory } from "./router-entry-history";
import type { Landing } from "./places-navigation";

const tab: Place = {
  id: "00000000-0000-4000-8000-000000000001",
  route: "duct-systems",
  document: null,
  work: null,
  fields: {},
  at: "2026-11-25T00:00:00Z",
};
const other: Place = {
  ...tab,
  id: "00000000-0000-4000-8000-000000000002",
  route: "fans",
};
const owner = (places: Place[]) =>
  createShellState({
    incarnation: 1,
    initial: {
      places: { places },
      selected: null,
      seen: {},
      delivered: {},
      lineage: {},
    },
    persist() {},
  });
const fansHref = "/fans?place=" + other.id;
type Host = ReturnType<typeof owner>;
const saved = (host: Host) => {
  const frame = host.read().Places.outcome;
  return placesFileSchema.parse(frame.kind === "success" && frame.value).places;
};

/** One window; `log` records every commit a sibling of the shell drew and every settled landing. */
function mountWindow(host: Host, entry: string) {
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
        <ShellNavigation>
          <Sibling />
        </ShellNavigation>
      </ShellKernelRoot>
    ),
  });
  const history = createMemoryEntryHistory({ initialEntries: [entry] });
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
  sessionStorage.clear();
});

test("a verb settles in the commit whose sibling layout effect first reads its address", async () => {
  const window = mountWindow(owner([tab, other]), "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  window.log.length = 0;
  let landing!: Landing;
  await act(async () => {
    landing = await window.settle(window.read().select(window.visit(), other));
  });
  expect(landing).toMatchObject({ kind: "landed", href: fansHref });
  await waitFor(() => expect(window.log).toContain(`painted ${fansHref} [1,2]`));
  // The sibling drew the address, the verb settled, and only then could that commit paint.
  expect(
    window.log.filter((line) => line.endsWith(`${fansHref} [1,2]`) || line.startsWith("settled")),
  ).toEqual([`commit ${fansHref} [1,2]`, `settled ${fansHref}`, `painted ${fansHref} [1,2]`]);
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

test("two drawn selections each settle at their own address", async () => {
  const window = mountWindow(owner([tab, other]), "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  let first!: Promise<Landing>;
  let second!: Promise<Landing>;
  await act(async () => {
    first = window.read().select(window.visit(), tab);
  });
  expect(await first).toMatchObject({ kind: "landed", href: "/duct-systems?place=" + tab.id });
  await act(async () => {
    second = window.read().select(window.visit(), other);
  });
  expect(await second).toMatchObject({ kind: "landed", href: fansHref });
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
    expect(await second).toMatchObject({ kind: "landed", href: fansHref });
  } finally {
    commit.mockRestore();
  }
});

test("a second selection queued on the old visit cannot overwrite the first landing", async () => {
  const window = mountWindow(owner([tab, other]), "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  let first!: Promise<Landing>;
  let second!: Promise<Landing>;
  await act(async () => {
    const visit = window.visit();
    first = window.read().select(visit, tab);
    second = window.read().select(visit, other);
  });
  expect(await first).toMatchObject({ kind: "landed", href: "/duct-systems?place=" + tab.id });
  expect(await second).toEqual({ kind: "stayed", reason: "superseded" });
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
