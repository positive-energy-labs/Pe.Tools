// @vitest-environment jsdom
import { useState, useSyncExternalStore, type ReactNode } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { Machine, Reading, RegisterRow } from "@pe/agent-contracts";
import type { BridgeSessionListEntry } from "@pe/host-contracts/operation-types";
import type { Recents } from "#/machine/open-model";
import { TooltipProvider } from "@pe/kit/lang/tooltip";
import { createShellState, type ShellState } from "../../../host/src/shell-state.ts";
import { OpenOwnerContext, type OpenOwner } from "#/machine/context";
import { inertOpenOwner } from "#/machine/open-owner.test-support";
import { MACHINE_SEEDS, OBSERVED_ICON } from "#/machine/open-examples";
import { followNotices } from "#/machine/notice-follow";
import { DeskDoors } from "#/shell/desk";
import { ShellLineScope } from "#/shell/line-scope";
import { SettingsBody } from "#/machine/body";
import type { GroupKey } from "#/machine/model";
import { useMachine } from "#/machine/use-machine";
import { RegisterFind } from "./find";
import { SentenceLine } from "./line-sentence";
import { Desk, DeskStateContext, useDeskState } from "./desk/desk";
import { machineFixture } from "../../../../packages/agent-contracts/tests/machine-fixture.ts";

let shell: ShellState;
let inventory: BridgeSessionListEntry[];
let machine: Reading<Machine>;
let recents: Recents;
let verbs: { id: string; label: string; refusal: string | null; open(): void }[];
vi.mock("#/host/resource-state", async (original) => ({
  ...(await original<typeof import("#/host/resource-state")>()),
  useInventory: () => ({ state: "ready", observation: { sessions: inventory } }),
}));
vi.mock("#/shell/places-navigation", () => ({ useShellNavigation: () => null }));
vi.mock("#/shell/kernel-scope", () => ({
  usePlaceVerbs: () => verbs,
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
  useEnvironmentAccess: () => ({ remote: true }),
  useEnvironmentReading: (request: { kind: string }) => ({
    remote: true,
    reading: request.kind === "machine" ? machine : { state: "ready", observation: recents },
  }),
  useEnvironmentReadingSlice: (_: unknown, select: (reading: Reading<Machine>) => unknown) => ({
    remote: true,
    reading: select(machine),
  }),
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

beforeEach(() => {
  inventory = [];
  recents = {};
  verbs = [];
  machine = MACHINE_SEEDS["no-revit"];
  vi.stubGlobal("CSS", { escape: (text: string) => text });
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  shell = createShellState({
    incarnation: 1,
    initial: {
      places: { places: [] },
      seen: {},
      replies: {},
      since: 0,
      selected: null,
      lineage: {},
    },
    persist() {},
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The /settings route's machine section, as that route draws it. */
function MachineSettings() {
  const reading = useMachine();
  const [group, setGroup] = useState<GroupKey | null>();
  return (
    <SettingsBody {...reading} shell="web" group={group} onGroup={setGroup} appearance={false} />
  );
}

/** The frame's desk with no tool up (navigation is mocked away), so the whole desk is in front. */
function WholeDesk() {
  const desk = useDeskState();
  return (
    <DeskStateContext value={desk}>
      <DeskDoors value={desk}>
        <Desk sheet={null} pane={1000} floor={0} />
      </DeskDoors>
    </DeskStateContext>
  );
}

function mount(body: ReactNode = <WholeDesk />, owner = inertOpenOwner) {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/pea"] }),
  });
  return render(
    <RouterContextProvider router={router}>
      <OpenOwnerContext value={owner}>
        <TooltipProvider>
          <ShellLineScope compact={false}>
            <SentenceLine />
            {body}
            <RegisterFind />
          </ShellLineScope>
        </TooltipProvider>
      </OpenOwnerContext>
    </RouterContextProvider>,
  );
}

test("Desk opens a recent model into its controlled home session", async () => {
  const fixture = machineFixture([{ session: "fixture-bridge", documents: [] }]);
  machine = { state: "ready", observation: fixture };
  recents = {
    result: {
      recents: [
        {
          year: 2025,
          title: "Fixture coordination",
          path: "C:/Fixture/Coordination.rvt",
          rank: 1,
          savedYear: 2025,
          savedYearFailure: null,
          isCloud: false,
          region: null,
          modelGuid: null,
          projectGuid: null,
        },
      ],
    },
  };
  const run = vi.fn(async () => ({ state: "done" }));
  const control = vi.fn<OpenOwner["control"]>(() => ({ label: "Open", refusal: null, run }));
  mount(<WholeDesk />, { ...inertOpenOwner, control });
  fireEvent.click(screen.getByRole("button", { name: "Open Fixture coordination" }));
  await waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(control).toHaveBeenCalledWith("open", {
    request: { source: "C:/Fixture/Coordination.rvt", into: { session: { id: "sdk-0" } } },
    refusal: null,
  });
});
const chord = (key: string, shiftKey = false) =>
  fireEvent.keyDown(window, { key, ctrlKey: true, shiftKey });

test("Tab and Shift+Tab walk the open sentence pickers in reading order", async () => {
  inventory = [
    {
      sessionId: "test-session",
      connected: true,
      openDocumentCount: 1,
      openDocuments: [
        {
          openId: "test-model",
          key: "project:file:c:/models/coordination.rvt",
          title: "Coordination",
          address: "C:\\Models\\Coordination.rvt",
          path: "C:\\Models\\Coordination.rvt",
          centralPath: null,
          isActive: true,
          isFamilyDocument: false,
          projectHome: null,
        },
      ],
    },
  ];
  mount();
  fireEvent.click(screen.getByRole("button", { name: "Choose a document" }));
  expect(await screen.findByRole("option", { name: /Coordination/ })).toBeTruthy();
  const documents = screen.getByRole("listbox", { name: /Open documents/ });
  fireEvent.keyDown(documents, { key: "Tab" });
  const tools = await screen.findByRole("listbox", { name: "Places and tools" });
  fireEvent.keyDown(tools, { key: "Tab", shiftKey: true });
  expect(await screen.findByRole("listbox", { name: /Open documents/ })).toBeTruthy();
});

test("Settings counts the running Revit whose documents cannot be picked yet", () => {
  const empty = MACHINE_SEEDS["no-revit"];
  if (empty.state !== "ready") throw Error("Expected a ready Machine fixture");
  machine = {
    state: "ready",
    observation: {
      ...empty.observation,
      revit: { ...empty.observation.revit, sessions: [OBSERVED_ICON] },
    },
  };
  mount(<MachineSettings />);
  expect(screen.getByText("1 running")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Document: No Revit is connected/ })).toBeTruthy();
});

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

test("Ctrl+L copies the full Place link and selects it in Find", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  mount();
  chord("l");
  expect(writeText).toHaveBeenCalledExactlyOnceWith(window.location.href);
  const field = await screen.findByRole<HTMLInputElement>("textbox", {
    name: /find across the app/i,
  });
  await waitFor(() => expect(field.value).toBe(window.location.href));
  expect(field.selectionStart).toBe(0);
  expect(field.selectionEnd).toBe(field.value.length);
});

test("Find reaches the current Place's Write verb", async () => {
  const open = vi.fn();
  verbs = [{ id: "write", label: "Write to Revit", refusal: null, open }];
  mount();
  chord("k", true);
  fireEvent.change(await screen.findByRole("textbox", { name: /find across the app/i }), {
    target: { value: "Write to Revit" },
  });
  fireEvent.click(await screen.findByText("Write to Revit"));
  expect(open).toHaveBeenCalledOnce();
});

test("the desk keeps one recent row per local document", () => {
  const recent = {
    title: "Coordination",
    path: "C:\\Models\\Coordination.rvt",
    year: 2025,
    isCloud: false,
    modelGuid: null,
    projectGuid: null,
    rank: 1,
    region: null,
    savedYear: 2025,
    savedYearFailure: null,
  };
  recents = {
    result: { recents: [recent, { ...recent, year: 2026, path: recent.path.toLowerCase() }] },
  };
  mount();
  expect(screen.getAllByRole("button", { name: "Open Coordination" })).toHaveLength(1);
});

test("a popped tray card remains unread on the Desk until the row is opened", async () => {
  const popped = vi.fn();
  const stop = followNotices("tray", popped);
  try {
    mount();
    expect(screen.queryByRole("button", { name: row.what })).toBeNull();
    await act(async () =>
      shell.project({ directory: [], rows: [row], delivery: { tray: true, looking: [] } }),
    );
    await waitFor(() =>
      expect(popped).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ notice: expect.objectContaining({ id: row.key }) }),
      ),
    );
    expect(screen.getByRole("complementary", { name: "The desk" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Finished, not yet read" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: row.what }));
    await waitFor(() =>
      expect(screen.queryByRole("img", { name: "Finished, not yet read" })).toBeNull(),
    );
    expect(shell.read().Runs.outcome).toMatchObject({
      value: { seen: { [row.key]: 8 } },
    });
  } finally {
    stop();
  }
});
