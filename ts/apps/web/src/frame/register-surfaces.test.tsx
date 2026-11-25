// @vitest-environment jsdom
import { useSyncExternalStore } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { RegisterRow } from "@pe/agent-contracts";
import { TooltipProvider } from "@pe/kit/lang/tooltip";
import { createShellState, type ShellState } from "../../../host/src/shell-state.ts";
import { OpenOwnerContext, type OpenOwner } from "#/machine/context";
import { followNotices } from "#/machine/notice-follow";
import { ShellLineScope } from "#/shell/line-scope";
import { RegisterFind } from "./find";
import { ControlPanel } from "./panel";

let shell: ShellState;
vi.mock("#/shell/places-navigation", () => ({ useShellNavigation: () => null }));
vi.mock("#/shell/kernel-scope", () => ({
  useKernelFrame: () => ({
    snapshot: { cut: useSyncExternalStore(shell.subscribe, shell.read, shell.read) },
  }),
}));
vi.mock("#/host/resource-stream", async (original) => ({
  ...(await original<typeof import("#/host/resource-stream")>()),
  shellReadings: () => ({ read: shell.read, latest: shell.read, subscribe: shell.subscribe }),
}));
vi.mock("#/host/pe-client", () => ({
  peClient: {
    call: async (_: string, { body }: { body: Parameters<ShellState["act"]>[0] }) =>
      shell.act(body),
  },
}));
vi.mock("#/host/environment-state", () => ({
  useEnvironmentAccess: () => ({ remote: false }),
  useEnvironmentReading: () => ({ remote: false, reading: { state: "absent" } }),
}));
vi.mock("#/navigation/surface-host", async (original) => ({
  ...(await original<typeof import("#/navigation/surface-host")>()),
  useSurfaceHost: () => ({ surface: "web" }),
}));

const row: RegisterRow = {
  key: "action:review",
  revision: 8,
  group: "waits",
  verb: "review",
  what: "Review coordination",
  where: "Mechanical room",
  says: "Coordination is ready.",
  at: null,
  url: null,
  act: null,
  threadId: null,
  author: null,
  basis: null,
  target: null,
  delivery: "ask",
};

const inertOwner: OpenOwner = {
  subscribe: () => () => {},
  version: () => 0,
  busy: () => null,
  fixture: null,
  view: {
    read: () => {
      throw Error("No open command was used");
    },
    setPage: () => {},
  },
  readings: {
    get: () => {
      throw Error("No open reading was used");
    },
    mount: () => () => {},
  },
  control: () => {
    throw Error("No open command was used");
  },
};

beforeEach(() => {
  shell = createShellState({
    incarnation: 1,
    initial: {
      places: { places: [], fields: {} },
      delivered: {},
      seen: {},
      selected: null,
      lineage: {},
    },
    persist() {},
  });
});
afterEach(cleanup);

function mount() {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/pea"] }),
  });
  return render(
    <RouterContextProvider router={router}>
      <OpenOwnerContext value={inertOwner}>
        <TooltipProvider>
          <ShellLineScope compact={false}>
            <ControlPanel />
            <RegisterFind />
          </ShellLineScope>
        </TooltipProvider>
      </OpenOwnerContext>
    </RouterContextProvider>,
  );
}
const chord = (key: string, shiftKey = false) =>
  fireEvent.keyDown(window, { key, ctrlKey: true, shiftKey });

test.each([true, false])(
  "the Find chord opens the sheet without a subject picker (shift: %s)",
  async (shift) => {
    mount();
    chord("k", shift);
    const field = await screen.findByRole("textbox", { name: /find across the app/i });
    expect(document.activeElement).toBe(field);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: /find across the app/i })).toBeNull();
  },
);

test("Ctrl+L opens Find with the full link selected", async () => {
  mount();
  chord("l");
  const field = await screen.findByRole<HTMLInputElement>("textbox", {
    name: /find across the app/i,
  });
  await waitFor(() => expect(field.value).toBe(window.location.href));
  expect(field.selectionStart).toBe(0);
  expect(field.selectionEnd).toBe(field.value.length);
});

test("a delivered tray card remains unread on the Desk until the row is opened", async () => {
  const delivered = vi.fn();
  const stop = followNotices("tray", delivered);
  try {
    mount();
    expect(screen.queryByRole("button", { name: row.what })).toBeNull();
    await act(async () =>
      shell.project([], { directory: [], rows: [row], delivery: { tray: true, looking: [] } }),
    );
    await waitFor(() => expect(delivered).toHaveBeenCalledExactlyOnceWith(row));
    chord(".");
    expect(screen.getByRole("dialog", { name: "Control panel: Desk" })).toBeTruthy();
    expect(screen.getByText("Unread")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: row.what }));
    await waitFor(() => expect(screen.queryByText("Unread")).toBeNull());
    expect(shell.read().Runs.outcome).toMatchObject({
      value: {
        delivered: { [row.key]: 8 },
        seen: { [row.key]: 8 },
      },
    });
  } finally {
    stop();
  }
});
