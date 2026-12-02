// @vitest-environment jsdom
import { createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import { placesFileSchema, type Place } from "@pe/agent-contracts";
import { createShellState } from "../../../host/src/shell-state";
import { shellReadings } from "#/host/resource-stream";
import { searchCodec } from "#/route/address-transport";
import { ShellKernelRoot, ShellNavigation, useShellNavigation } from "./kernel-root";
import { createMemoryEntryHistory } from "@pe/web-kernel/shell/browser-address";
import { createShellKernel } from "./kernel";
import type { Landing } from "./places-navigation";

const tab: Place = {
  id: "00000000-0000-4000-8000-000000000001",
  route: "duct-systems",
  document: null,
  work: null,
  fields: {},
  at: "2026-11-25T00:00:00Z",
};
const owner = (places: Place[] = []) =>
  createShellState({
    incarnation: 1,
    initial: {
      places: { places },
      selected: null,
      seen: {},
      replies: {},
      since: 0,
      lineage: {},
    },
    persist() {},
  });
type Host = ReturnType<typeof owner>;
type Send = Parameters<typeof createShellKernel>[0]["sendPlace"];
function answer(host: Host, intent: Parameters<Send>[0]) {
  const result = host.act(intent);
  if (result.kind === "held") throw Error("Unexpected held Place act");
  return result;
}
function saved(shell: Host) {
  const frame = shell.read().Places.outcome;
  return placesFileSchema.parse(frame.kind === "success" && frame.value);
}
function mountWindow(host: Host, sendPlace: Send, entry = "/duct-systems") {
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
      <ShellKernelRoot
        readings={readings}
        sendPlace={sendPlace}
        placeTicket={async () => host.issuePlaceTicket()}
      >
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
    new Promise((resolve) => sends.push(() => resolve(answer(host, intent))));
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
  await act(async () => b.resume());
  await waitFor(() => expect(b.read().active?.id).toBe(winner.id));
  expect(new URLSearchParams(b.history.location.search).get("place")).toBe(winner.id);
  expect(b.read().failure).toBeNull();
  expect(b.read().tabs).toEqual([winner]);
  expect(sends).toHaveLength(2);
});

test("a field patch waits for the changed Place to draw without changing the address", async () => {
  const host = owner([tab]);
  const intents: Parameters<Send>[0][] = [];
  const href = "/duct-systems?place=" + tab.id;
  const window = mountWindow(
    host,
    async (intent) => {
      intents.push(intent);
      const result = host.act(intent);
      if (result.kind === "held") throw Error("Unexpected held Place act");
      return result;
    },
    href,
  );
  await waitFor(() => expect(window.history.location.href).toBe(href));
  window.hold();
  let landing!: Promise<Landing>;
  await act(async () => {
    landing = window.read().patch({ system: JSON.stringify({ kind: "ids", ids: [] }) });
  });
  expect(intents[0]).toMatchObject({ kind: "patch-place", id: tab.id, on: null });
  expect(window.read().tabs).toEqual([tab]);
  expect(window.history.location.href).toBe(href);
  await act(async () => window.resume());
  expect(await landing).toMatchObject({ kind: "landed", href });
});

test("two independent closes in one window both reach the host", async () => {
  const other = {
    ...tab,
    id: "00000000-0000-4000-8000-000000000002",
  };
  const host = owner([tab, other]);
  const sends: (() => void)[] = [];
  const sendPlace: Send = (intent) =>
    new Promise((resolve) => sends.push(() => resolve(answer(host, intent))));
  const window = mountWindow(host, sendPlace, "/pea");
  await waitFor(() => expect(window.read().ready).toBe(true));
  await act(async () => {
    void window.read().close(tab);
    void window.read().close(other);
  });
  expect(sends).toHaveLength(1);
  await act(async () => sends[0]!());
  await waitFor(() => expect(sends).toHaveLength(2));
  await act(async () => sends[1]!());
  expect(saved(host).places).toEqual([]);
  expect(window.read().failure).toBeNull();
});

test("a delayed close receipt cannot reopen its already closed neighbor", async () => {
  const other = {
    ...tab,
    id: "00000000-0000-4000-8000-000000000002",
    route: "fans",
  };
  const host = owner([tab, other]);
  let acknowledge: (() => void) | undefined;
  const sendPlace: Send = async (intent) => {
    const result = answer(host, intent);
    return intent.kind === "close-place" && intent.id === tab.id
      ? new Promise((resolve) => {
          acknowledge = () => resolve(result);
        })
      : result;
  };
  const window = mountWindow(host, sendPlace);
  await waitFor(() =>
    expect(new URLSearchParams(window.history.location.search).get("place")).toBe(tab.id),
  );
  expect(window.read().active?.id).toBe(tab.id);
  await act(async () => {
    void window.read().close(tab);
  });
  await waitFor(() => expect(acknowledge).toBeDefined());
  await act(async () => {
    answer(host, { kind: "close-place", id: other.id, reads: {} });
    acknowledge!();
  });
  expect(saved(host).places).toEqual([]);
  await waitFor(() => expect(window.history.location.pathname).toBe("/pea"));
  expect(window.read().failure).toBeNull();
});
