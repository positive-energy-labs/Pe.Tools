// @vitest-environment jsdom
import { useState, type ComponentProps } from "react";
import type { Machine, Reading } from "@pe/agent-contracts";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import { acknowledgeUpdate } from "#/host/install";
import { alignRevitBootstrap, switchRemoteAdministration, switchShare } from "#/host/machine";
import { BAY_YOURS_25, MACHINE_SEEDS } from "./open-examples";
import { GENERATED_FROM } from "@pe/host-contracts/pe-revit-contract";
import { Button } from "@pe/kit/lang/button";
import { BootstrapAlignment } from "./bootstrap";

import { SettingsBody } from "./body";
import { resetAgentSettingsStoreForTests } from "./agent-settings";
import { LaneId } from "@pe/agent-contracts/pea-session";
import * as agentLanes from "#/host/agent-lanes";
import { machineOf, shareState } from "./model";
import { ShareSettings } from "./share";
import { UpdateGroup, UpdateResultLine } from "./update";
import { OpenOwnerContext, type OpenOwner } from "./context";

const surface = vi.hoisted(() => ({ surface: "web", native: false }));
const go = vi.hoisted(() => vi.fn());
vi.mock("#/navigation/state", () => ({ useDestination: () => go }));
vi.mock("#/navigation/surface-host", () => ({ useSurfaceHost: () => surface }));

vi.mock("#/host/machine", async (original) => ({
  ...(await original<typeof import("#/host/machine")>()),
  alignRevitBootstrap: vi.fn(async () => ({ id: "alignment", state: "succeeded" })),
  switchShare: vi.fn(async () => {}),
  switchRemoteAdministration: vi.fn(async () => {}),
}));

vi.mock("#/host/install", () => ({
  acknowledgeUpdate: vi.fn(async () => {}),
  recheckUpdate: vi.fn(async () => {}),
}));
vi.mock("#/components/feedback-picker", () => ({
  FeedbackPicker: () => <Button label="feedback">feedback</Button>,
}));
vi.mock("@tanstack/react-devtools", () => ({
  TanStackDevtools: () => <div data-testid="devtools-launcher" />,
}));
afterEach(() => {
  cleanup();
  resetAgentSettingsStoreForTests();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  surface.native = false;
});

function Body({ reading, shell }: { reading: Reading<Machine>; shell: "web" | "tray" }) {
  const [group, setGroup] = useState<ComponentProps<typeof SettingsBody>["group"]>();
  return (
    <SettingsBody
      reading={reading}
      fixture={false}
      shell={shell}
      group={group}
      onGroup={setGroup}
    />
  );
}
const body = (reading: Reading<Machine>, shell: "web" | "tray" = "web") =>
  render(<Body reading={reading} shell={shell} />);

const header = (label: string) =>
  within(screen.getByRole("region", { name: label })).getAllByRole("button")[0]!;

test.each([
  ["share.installed-only", "Off"],
  ["share.foreign-config", "Unknown"],
])("a %s sharing refusal reports the connection state", (code, text) => {
  const machine = machineOf(MACHINE_SEEDS["no-revit"])!;
  const share = {
    ...machine.share!,
    state: "refused" as const,
    url: null,
    refusal: { code, detail: "Sharing status unavailable" },
  };
  expect(shareState({ ...machine, share }).text).toBe(text);
});

test("a requested change does not replace the observed sharing state", () => {
  const machine = machineOf(MACHINE_SEEDS["no-revit"])!;
  const share = { ...machine.share!, state: "off" as const, desired: "on" as const, url: null };
  expect(shareState({ ...machine, share }).text).toBe("Off");
});

test.each(["checkout", "installed"] as const)("the Host row names the %s build", (payload) => {
  const machine = machineOf(MACHINE_SEEDS["no-revit"])!;
  const observation = { ...machine, host: { ...machine.host!, version: "test-version", payload } };
  render(
    <SettingsBody reading={{ state: "ready", observation }} fixture shell="web" group={null} />,
  );
  expect(header("Host").textContent).toContain(`test-version · ${payload}`);
});

test("the addressed Revit settings group supplies its lifecycle scope", () => {
  const owner = {
    subscribe: () => () => {},
    version: () => 0,
    busy: () => null,
  } as unknown as OpenOwner;
  render(
    <OpenOwnerContext value={owner}>
      <SettingsBody reading={MACHINE_SEEDS["patch-bay"]} fixture shell="web" group="revit" />
    </OpenOwnerContext>,
  );
  expect(screen.getByLabelText("Revit runtime")).toBeTruthy();
});

test("frozen Settings does not open a host transport for lifecycle controls", async () => {
  const source = vi.fn();
  const fetch = vi.fn();
  vi.stubGlobal("EventSource", source);
  vi.stubGlobal("fetch", fetch);
  render(<SettingsBody reading={MACHINE_SEEDS["blocked-plan"]} fixture shell="tray" />);
  await Promise.resolve();
  expect(screen.getByRole("group", { name: "Settings sections" })).toBeTruthy();
  expect(source).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

describe("consent", () => {
  test("receipt recovery failure retains request identity without a confirmed receipt", () => {
    const machine = machineOf(MACHINE_SEEDS["no-revit"])!;
    render(
      <UpdateGroup
        reading={{
          state: "ready",
          observation: {
            ...machine,
            update: {
              ...machine.update,
              requestId: "exact-request",
              receipt: null,
              lifecycle: {
                state: "host-starting",
                overdue: true,
                dismissed: false,
                evidence: null,
                deadlineAtUtc: "2026-10-10T00:00:30Z",
                requestId: "exact-request",
                version: "0.7.1",
                startedAtUtc: "2026-10-10T00:00:00Z",
                source: "web",
                revitWindows: 0,
              },
              receiptLeg: {
                observedAtUtc: null,
                attemptedAtUtc: "2026-10-10T00:00:00Z",
                error: "op unavailable",
              },
            },
          },
        }}
        fixture={false}
      />,
    );
    expect(
      screen.getByText("The update has not reported yet. Pe.Tools is still checking."),
    ).toBeTruthy();
    const receipt = within(screen.getByLabelText("Update progress"));
    expect(receipt.queryByText("Technical details")).toBeNull();
    expect(receipt.getByRole("button", { name: "Abandon update request" })).toBeTruthy();
  });

  test("a verified update retains restoration warnings", () => {
    const machine = machineOf(MACHINE_SEEDS["receipt-handoff"])!;
    render(
      <UpdateGroup
        reading={{
          state: "ready",
          observation: {
            ...machine,
            update: {
              ...machine.update,
              lifecycle: {
                state: "result",
                evidence: {
                  installation: "succeeded",
                  reopening: "failed",
                  restart: "failed",
                  documents: ["cloud"],
                  closure: [],
                  reason: null,
                },
                requestId: "restore-warning",
                version: "0.7.1",
                source: "web",
                startedAtUtc: "2026-10-10T00:00:00Z",
                finishedAtUtc: "2026-10-10T00:01:00Z",
              },
              receipt: {
                ...machine.update.receipt!,
                state: "ok",
                legs: [
                  {
                    name: "reopen:cloud",
                    status: "failed",
                    observedAtUtc: "2026-10-10T00:00:00Z",
                    detail: "Reopen failed",
                    exitCode: 1,
                  },
                ],
              },
            },
          },
        }}
        fixture={false}
      />,
    );
    expect(screen.getByLabelText("Update progress").textContent).toContain(
      "Could not reopen cloud.",
    );
    expect(screen.getByLabelText("Update progress").textContent).toContain(
      "Pe.Tools did not restart automatically.",
    );
  });
  test("is refused while a blocker stands, with the blocking Revit's pid", () => {
    body(MACHINE_SEEDS["blocked-plan"]);
    const blocker = screen.getByLabelText("blocker");
    expect(blocker.textContent).toContain("pid 2501");
    expect(blocker.textContent).toContain("project-a Tower.rvt");
    expect(
      screen.getByText(
        "Resolve the Revit issue above before updating. Tools closes Revit and tries to reopen your documents.",
      ),
    ).toBeTruthy();
    const consent = screen.getByRole("button", { name: /^Update$/ });
    expect(
      consent.getAttribute("aria-disabled") === "true" || consent.hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.click(consent);
    expect(acknowledgeUpdate).not.toHaveBeenCalled();
  });

  test("binds the plan id when nothing blocks", () => {
    body(MACHINE_SEEDS["waiting-plan"]);
    fireEvent.click(screen.getByRole("button", { name: "close 3 Revits and update" }));
    expect(acknowledgeUpdate).toHaveBeenCalledWith("plan-20261008-1712-7f3a", "web");
  });
});

describe("sharing", () => {
  test("fixtures and disconnected controls cannot change sharing or administration", () => {
    const machine = machineOf(MACHINE_SEEDS["no-revit"])!;
    render(<ShareSettings machine={machine} fixture={true} stale={false} />);
    for (const control of screen.getAllByRole("switch")) {
      expect(control.hasAttribute("data-disabled")).toBe(true);
      fireEvent.click(control);
    }
    expect(switchShare).not.toHaveBeenCalled();
    expect(switchRemoteAdministration).not.toHaveBeenCalled();
  });
});

describe("shells", () => {
  beforeEach(() => history.replaceState(null, "", "/?fixture=blocked-plan"));
  afterEach(() => history.replaceState(null, "", "/"));

  test("only a native tray capability can quit the host and open a window", () => {
    body(MACHINE_SEEDS["no-revit"], "tray");
    fireEvent.click(header("Host"));
    for (const name of ["open window", "Quit Tools"])
      expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
    cleanup();
    surface.native = true;
    body(MACHINE_SEEDS["no-revit"], "tray");
    fireEvent.click(header("Host"));
    for (const name of ["open window", "Quit Tools"])
      expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBeNull();
    cleanup();
    body(MACHINE_SEEDS["no-revit"], "web");
    fireEvent.click(header("Host"));
    for (const name of ["open window", "Quit Tools"])
      expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
  });
});

const bootstrapBase = Object.values(MACHINE_SEEDS).find((seed) => seed.state === "ready")!;
const bootstrapEmpty = {
  ...(bootstrapBase as { observation: Machine }).observation,
  revit: { years: [2025], sessions: [], unclassifiedAttachments: [] },
} as Machine;

test("Machine installs the selected year only after explicit confirmation of the pinned SDK", async () => {
  render(<BootstrapAlignment machine={bootstrapEmpty} refusal={null} />);
  fireEvent.click(screen.getByRole("button", { name: "Align Revit 2025 add-ins with this build" }));
  expect(alignRevitBootstrap).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: `Install Revit 2025 add-ins for SDK ${GENERATED_FROM}` }),
  );
  expect(alignRevitBootstrap).toHaveBeenCalledWith("2025", GENERATED_FROM);
  expect(await screen.findByText("Revit add-in installed.")).toBeTruthy();
  const details = screen.getByText("Technical details").closest("details");
  expect(details?.open).toBe(false);
  expect(details?.textContent).toContain('"id": "alignment"');
});

test("Machine asks the user to close Revit and keeps the blocking window in the details", () => {
  render(
    <BootstrapAlignment
      machine={{ ...bootstrapEmpty, revit: { ...bootstrapEmpty.revit, sessions: [BAY_YOURS_25] } }}
      refusal={null}
    />,
  );
  const button = screen.getByRole("button", { name: "Align Revit 2025 add-ins with this build" });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(button);
  expect(alignRevitBootstrap).not.toHaveBeenCalled();
  expect(screen.getByText("Close every Revit window before installing the add-ins.")).toBeTruthy();
  const details = screen.getByText("Technical details").closest("details");
  expect(details?.open).toBe(false);
  expect(details?.textContent).toMatch(/Revit 2025.*18244/);
});

test("the folded Pea providers header surfaces the host's current lane state", async () => {
  const spy = vi.spyOn(agentLanes, "useLanes").mockReturnValue([
    {
      id: LaneId.make("codex"),
      engine: "codex",
      pays: "subscription",
      via: { kind: "direct" },
      state: { is: "needs", why: "not-installed" },
    },
  ]);
  try {
    render(
      <SettingsBody reading={MACHINE_SEEDS["no-revit"]} fixture={false} shell="web" group={null} />,
    );
    await waitFor(() => expect(header("Pea providers").textContent).toContain("not installed"));
  } finally {
    spy.mockRestore();
  }
});

test.each([
  {
    name: "failed MSI and failed recovery",
    installation: "failed",
    reopening: "failed",
    restart: "failed",
    documents: ["Tower.rvt"],
    closure: [],
    sentences: [
      "The installer could not install the update.",
      "Could not reopen Tower.rvt.",
      "Pe.Tools did not restart automatically.",
    ],
  },
  {
    name: "documents reopened but app restart failed",
    installation: "succeeded",
    reopening: "succeeded",
    restart: "failed",
    documents: [],
    closure: [],
    sentences: [
      "Updated to 0.7.38.",
      "Revit documents reopened.",
      "Pe.Tools did not restart automatically.",
    ],
  },
  {
    name: "already current without an install leg",
    installation: "not-attempted",
    reopening: "not-attempted",
    restart: "not-attempted",
    documents: [],
    closure: [],
    sentences: [
      "No installation was attempted.",
      "The update did not attempt to reopen any Revit documents.",
      "No Pe.Tools restart was attempted.",
    ],
  },
  {
    name: "Revit closure unconfirmed",
    installation: "not-attempted",
    reopening: "not-attempted",
    restart: "not-attempted",
    documents: [],
    closure: [{ session: "Revit 2026 (process 12)", verdict: "not-confirmed" }],
    sentences: [
      "No installation was attempted.",
      "The update did not attempt to reopen any Revit documents.",
      "No Pe.Tools restart was attempted.",
      "Could not confirm closure of Revit 2026 (process 12).",
    ],
  },
] as const)(
  "update copy says only the evidence for $name",
  ({ name, sentences, documents, closure, ...evidence }) => {
    render(
      <UpdateResultLine
        version="0.7.38"
        evidence={{ ...evidence, reason: null, documents: [...documents], closure: [...closure] }}
      />,
    );
    for (const line of sentences) expect(screen.getByText(line)).toBeTruthy();
    expect(screen.queryByText(/stayed open/i)).toBeNull();
  },
);
