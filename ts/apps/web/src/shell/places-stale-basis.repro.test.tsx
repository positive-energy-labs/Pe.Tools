// @vitest-environment jsdom
import { createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import { documentKeySchema, placesFileSchema, type ThreadTab } from "@pe/agent-contracts";
import { createShellState } from "../../../host/src/shell-state";
import { shellReadings } from "#/host/resource-stream";
import { searchCodec } from "#/route/address-transport";
import { ShellKernelRoot, ShellNavigation, useShellNavigation } from "./kernel-root";
import { createMemoryEntryHistory } from "./router-entry-history";
import { createShellKernel } from "./kernel";
import type { Landing } from "./places-navigation";

const tab: ThreadTab = {
  id: "00000000-0000-4000-8000-000000000001",
  route: "duct-systems",
  link: "/duct-systems",
  at: "2026-11-25T00:00:00Z",
};
const key = documentKeySchema.parse("project:file:c:/models/a.rvt");
const owner = (places: ThreadTab[] = []) =>
  createShellState({
    incarnation: 1,
    initial: {
      places: { places, fields: {} },
      selected: null,
      seen: {},
      delivered: {},
      lineage: {},
    },
    persist() {},
  });
type Host = ReturnType<typeof owner>;
type Send = Parameters<typeof createShellKernel>[0]["sendPlace"];
function saved(shell: Host) {
  const frame = shell.read().Places.outcome;
  return placesFileSchema.parse(frame.kind === "success" && frame.value);
}
function mountWindow(host: Host, sendPlace: Send, entry = tab.link) {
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
  let nav: ReturnType<typeof useShellNavigation>;
  function Probe() {
    nav = useShellNavigation();
    return null;
  }
  const routeTree = createRootRoute({
    component: () => (
      <ShellKernelRoot readings={readings} sendPlace={sendPlace}>
        <ShellNavigation>
          <Probe />
        </ShellNavigation>
      </ShellKernelRoot>
    ),
  });
  const history = createMemoryEntryHistory({ initialEntries: [entry] });
  const router = createRouter({ routeTree, history, ...searchCodec });
  render(<RouterProvider router={router} />);
  return {
    history,
    read: () => nav!,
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

test("a losing enrollment should converge when another window saved the same link", async () => {
  const host = owner();
  const sends: (() => void)[] = [];
  const sendPlace: Send = (intent) =>
    new Promise((resolve) => sends.push(() => resolve(host.act(intent))));
  const a = mountWindow(host, sendPlace);
  const b = mountWindow(host, sendPlace);
  await waitFor(() => expect(sends).toHaveLength(2));
  b.hold();
  await act(async () => {
    sends[0]();
  });
  await act(async () => {
    sends[1]();
  });
  const [winner] = saved(host).places;
  expect(saved(host).places).toHaveLength(1);
  expect(a.read().active?.id).toBe(winner.id);
  expect(b.read().active?.id).toBe(winner.id);
  expect(b.history.location.state).toMatchObject({ __peRouteTab: { id: winner.id } });
  expect(b.read().failure).toBeNull();
  await act(async () => b.resume());
  expect(b.read().tabs).toEqual([winner]);
  expect(sends).toHaveLength(2);
});

test("a parked-field write cannot strand a one-window retarget's Place link", async () => {
  const host = owner([tab]);
  let sent = 0;
  const sendPlace: Send = async (intent) => {
    sent++;
    expect(
      host.act({
        kind: "write-fields",
        key,
        expected: 0,
        park: true,
        fields: { "route:duct-systems:system": "SA" },
        reads: { Inventory: host.read().Inventory.basis, Places: host.read().Places.basis },
      }).kind,
    ).toBe("committed");
    return host.act(intent);
  };
  const b = mountWindow(host, sendPlace);
  await waitFor(() =>
    expect(b.history.location.state).toMatchObject({ __peRouteTab: { id: tab.id } }),
  );
  await act(() => b.read().retarget(tab, key));
  expect(sent).toBe(1);
  expect(new URLSearchParams(b.history.location.search).get("target")).toBe(key);
  expect(b.read().target).toBe(key);
  expect(new URL(saved(host).places[0].link, "http://fixture").searchParams.get("target")).toBe(
    key,
  );
  expect(b.read().failure).toBeNull();
});

test("a conflicting retarget leaves the host's edit intact and shows the refusal", async () => {
  const host = owner([tab]);
  const otherLink = "/duct-systems?target=project%3Afile%3Ac%3A%2Fmodels%2Fb.rvt";
  const window = mountWindow(host, async (intent) => {
    expect(
      host.act({ kind: "retarget-place", reads: {}, prior: tab, link: otherLink, at: tab.at }).kind,
    ).toBe("place-saved");
    return host.act(intent);
  });
  await waitFor(() =>
    expect(window.history.location.state).toMatchObject({ __peRouteTab: { id: tab.id } }),
  );
  await act(() => window.read().retarget(tab, key));
  expect(saved(host).places[0].link).toBe(otherLink);
  expect(window.history.location.search).toBe("");
  expect(window.read().failure).toBe("Places update refused (stale-basis).");
});

test("the picker uses its accepted Place edit while the stream is held", async () => {
  const host = owner([tab]);
  const intents: Parameters<Send>[0][] = [];
  const window = mountWindow(host, async (intent) => {
    intents.push(intent);
    return host.act(intent);
  });
  await waitFor(() =>
    expect(window.history.location.state).toMatchObject({ __peRouteTab: { id: tab.id } }),
  );
  const edited = `${tab.link}?target=${encodeURIComponent(key)}`;
  window.hold();
  await act(() => window.history.push(edited, window.history.location.state));
  const [accepted] = saved(host).places;
  expect(accepted.link).toBe(edited);
  expect(window.read().tabs).toEqual([tab]);

  const otherKey = documentKeySchema.parse("project:file:c:/models/b.rvt");
  let landing!: Promise<Landing>;
  await act(async () => {
    landing = window.read().retarget(null, otherKey);
  });
  await waitFor(() => expect(window.read().target).toBe(otherKey));
  expect(intents[1]).toMatchObject({ kind: "retarget-place", prior: accepted });
  expect(window.read().failure).toBeNull();
  // The retarget lands once the stream draws the basis its receipt was saved at.
  await act(async () => window.resume());
  expect((await landing).kind).toBe("landed");
});

test("two independent closes in one window both reach the host", async () => {
  const other = {
    ...tab,
    id: "00000000-0000-4000-8000-000000000002",
    link: "/duct-systems?view=2",
  };
  const host = owner([tab, other]);
  const sends: (() => void)[] = [];
  const sendPlace: Send = (intent) =>
    new Promise((resolve) => sends.push(() => resolve(host.act(intent))));
  const window = mountWindow(host, sendPlace, "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  await act(async () => {
    void window.read().close(tab);
    void window.read().close(other);
  });
  expect(sends).toHaveLength(2);
  await act(async () => {
    sends[1]!();
    sends[0]!();
  });
  expect(saved(host).places).toEqual([]);
  expect(window.read().failure).toBeNull();
});

test("a delayed close receipt cannot reopen its already closed neighbor", async () => {
  const other = {
    ...tab,
    id: "00000000-0000-4000-8000-000000000002",
    route: "fans",
    link: "/fans",
  };
  const host = owner([tab, other]);
  let acknowledge: () => void = () => {
    throw Error("The first close did not reach the host");
  };
  const sendPlace: Send = async (intent) => {
    const result = host.act(intent);
    return intent.kind === "close-place" && intent.prior.id === tab.id
      ? new Promise((resolve) => {
          acknowledge = () => resolve(result);
        })
      : result;
  };
  const window = mountWindow(host, sendPlace);
  await waitFor(() =>
    expect(window.history.location.state).toMatchObject({ __peRouteTab: { id: tab.id } }),
  );
  expect(window.read().active?.id).toBe(tab.id);
  await act(async () => {
    void window.read().close(tab);
    void window.read().close(other);
    acknowledge();
  });
  expect(saved(host).places).toEqual([]);
  await waitFor(() => expect(window.history.location.pathname).toBe("/pea"));
  expect(window.read().failure).toBeNull();
});
