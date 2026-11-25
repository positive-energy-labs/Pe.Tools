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
    initial: { places: { places, fields: {} }, selected: null, seen: {}, delivered: {}, lineage: {} },
    persist() {},
  });
type Host = ReturnType<typeof owner>;
type Save = Parameters<typeof createShellKernel>[0]["savePlaces"];
const replace = (shell: Host, places: ThreadTab[], basis = shell.read().Places.basis) =>
  shell.act({ kind: "replace-tabs", places, reads: { Places: basis } });
function saved(shell: Host) {
  const frame = shell.read().Places.outcome;
  return placesFileSchema.parse(frame.kind === "success" && frame.value);
}
function mountWindow(host: Host, savePlaces: Save, entry = tab.link) {
  const readings = shellReadings({
    subscribe: (_request, accept) =>
      host.subscribe((value) => accept({ kind: "snapshot", key: "shell", value })),
    dirty() {},
  });
  let nav: ReturnType<typeof useShellNavigation>;
  function Probe() {
    nav = useShellNavigation();
    return null;
  }
  const routeTree = createRootRoute({
    component: () => (
      <ShellKernelRoot readings={readings} savePlaces={savePlaces}>
        <ShellNavigation><Probe /></ShellNavigation>
      </ShellKernelRoot>
    ),
  });
  const history = createMemoryEntryHistory({ initialEntries: [entry] });
  const router = createRouter({ routeTree, history, ...searchCodec });
  render(<RouterProvider router={router} />);
  return { history, read: () => nav! };
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

test("a losing enrollment should converge when another window saved the same link", async () => {
  const host = owner();
  const sends: (() => void)[] = [];
  const stamped: Parameters<Save>[1][] = [];
  const savePlaces: Save = (places, basis) => {
    stamped.push(basis);
    return new Promise((resolve) => sends.push(() => resolve(replace(host, places, basis))));
  };
  const a = mountWindow(host, savePlaces);
  const b = mountWindow(host, savePlaces);
  await waitFor(() => expect(sends).toHaveLength(2));
  expect(stamped).toEqual([host.read().Places.basis, host.read().Places.basis]);
  await act(async () => { sends[0](); });
  await act(async () => { sends[1](); });
  const [winner] = saved(host).places;
  expect(a.read().active?.id).toBe(winner.id);
  expect(b.read().active?.id).toBe(winner.id);
  expect(b.history.location.state).toMatchObject({ __peRouteTab: { id: winner.id } });
  expect(b.read().failure).toBeNull();
});

test("a parked-field write cannot strand a one-window retarget's Place link", async () => {
  const host = owner([tab]);
  let sent = 0;
  const savePlaces: Save = async (places, basis) => {
    sent++;
    expect(basis).toEqual(host.read().Places.basis);
    expect(host.act({
      kind: "write-fields", key, expected: 0, park: true,
      fields: { "route:duct-systems:system": "SA" },
      reads: { Inventory: host.read().Inventory.basis, Places: basis },
    }).kind).toBe("committed");
    return replace(host, places, basis);
  };
  const b = mountWindow(host, savePlaces);
  await waitFor(() => expect(b.history.location.state).toMatchObject({ __peRouteTab: { id: tab.id } }));
  await act(() => b.read().retarget(tab, key));
  await waitFor(() => expect(sent).toBeGreaterThan(0));
  expect(new URLSearchParams(b.history.location.search).get("target")).toBe(key);
  expect(b.read().target).toBe(key);
  expect(new URL(saved(host).places[0].link, "http://fixture").searchParams.get("target")).toBe(key);
});

test("two independent closes in one window both reach the host", async () => {
  const other = { ...tab, id: "00000000-0000-4000-8000-000000000002", link: "/duct-systems?view=2" };
  const host = owner([tab, other]);
  const sends: (() => void)[] = [];
  const savePlaces: Save = (places, basis) =>
    new Promise((resolve) => sends.push(() => resolve(replace(host, places, basis))));
  const window = mountWindow(host, savePlaces, "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  await act(async () => {
    void window.read().close(tab);
    void window.read().close(other);
  });
  expect(sends).toHaveLength(2);
  await act(async () => { sends[1]!(); sends[0]!(); });
  expect(saved(host).places).toEqual([]);
  expect(window.read().failure).toBeNull();
});
