// @vitest-environment jsdom
/**
 * The install scrim: shown while the host's receipt runs, gone once the host settles, and across
 * the host's absence it polls for the successor and reloads the page when a different build answers.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { updateInProgress } from "@pe/agent-contracts";

import { MACHINE_SEEDS } from "./open-examples";

import { InstallGate, SUCCESSOR_POLL_MS, SUCCESSOR_WAIT_MS } from "./install-scrim";

vi.mock("@pe/web-kernel/host/runtime", () => ({
  hostFetch: (url: string, init?: RequestInit) => fetch(url, init),
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

test("two surfaces block as soon as the host admits an update, before an installer receipt", () => {
  const machine = MACHINE_SEEDS.disconnected.previous;
  const lifecycle = machine.update.lifecycle;
  if (!updateInProgress(lifecycle)) throw Error("Expected an in-progress fixture");
  const reading = {
    state: "ready" as const,
    observation: {
      ...machine,
      update: {
        ...machine.update,
        receipt: null,
        lifecycle: {
          ...lifecycle,
          state: "preparing" as const,
          dialog: "blocking" as const,
          deadlineAtUtc: "",
          outcome: { status: "pending" as const, evidence: null },
        },
      },
    },
  };
  render(<InstallGate reading={reading} fixture={false} />);
  expect(screen.queryByRole("dialog")).toBeTruthy();
  cleanup();
  render(<InstallGate reading={reading} fixture={false} />);
  expect(screen.queryByRole("dialog")).toBeTruthy();
});

test("a gone host keeps the scrim, polls, and reloads once a different build answers", async () => {
  const answers = ["down", "same", "successor"] as const;
  const probe = vi.fn(async () => answers[Math.min(probe.mock.calls.length - 1, 2)]!);
  const reload = vi.fn();
  render(
    <InstallGate
      reading={MACHINE_SEEDS.disconnected}
      fixture={false}
      probe={probe}
      reload={reload}
    />,
  );
  await settle();
  expect(screen.getByRole("dialog").textContent).toContain(
    "This window lost its connection. The update may still be running. We will keep checking.",
  );
  expect(probe).toHaveBeenCalledWith("0.7.0", 18422);
  expect(reload).not.toHaveBeenCalled();
  await tick(SUCCESSOR_POLL_MS);
  expect(reload).not.toHaveBeenCalled();
  await tick(SUCCESSOR_POLL_MS);
  expect(probe).toHaveBeenCalledTimes(3);
  expect(reload).toHaveBeenCalledOnce();
  await tick(SUCCESSOR_POLL_MS * 3);
  expect(probe).toHaveBeenCalledTimes(3);
});

test("a disconnected window keeps checking for each minute of a ten-minute update", async () => {
  const probe = vi.fn(async () => "down" as const);
  const reload = vi.fn();
  render(
    <InstallGate
      reading={MACHINE_SEEDS.disconnected}
      fixture={false}
      probe={probe}
      reload={reload}
    />,
  );
  await settle();
  for (let minute = 0; minute <= 10; minute++) {
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain(
      "This window lost its connection. The update may still be running. We will keep checking.",
    );
    expect(dialog.textContent).not.toContain("Start menu");
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    if (minute < 10) await tick(60_000);
  }
  act(() => screen.getByRole("button", { name: "Dismiss" }).click());
  expect(screen.queryByRole("dialog")).toBeNull();
  await tick(SUCCESSOR_WAIT_MS - 10 * 60_000);
  expect(screen.getByRole("status").textContent).toContain(
    "To find Pe.Tools at its current address, open Pe.Tools Tray from the Start menu.",
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  const calls = probe.mock.calls.length;
  await tick(SUCCESSOR_POLL_MS);
  expect(probe.mock.calls.length).toBe(calls + 1);
  expect(reload).not.toHaveBeenCalled();
});

test("a late handoff warns a surface after the shared dialog was dismissed", () => {
  const machine = MACHINE_SEEDS.disconnected.previous;
  const lifecycle = machine.update.lifecycle;
  if (!updateInProgress(lifecycle)) throw Error("Expected an in-progress fixture");
  const draw = (state: typeof lifecycle.state, dismissed: boolean) => (
    <InstallGate
      fixture={false}
      reading={{
        state: "ready",
        observation: {
          ...machine,
          update: {
            ...machine.update,
            lifecycle:
              state === "preparing" || state === "host-starting"
                ? {
                    ...lifecycle,
                    state,
                    dialog: dismissed ? "dismissed" : "dismissible",
                    deadlineAtUtc: "",
                    outcome: { status: "pending", evidence: null },
                  }
                : { ...lifecycle, state, outcome: { status: "pending", evidence: null } },
          },
        },
      }}
    />
  );
  const { rerender } = render(draw("preparing", false));
  expect(screen.getByRole("dialog").textContent).toContain(
    "The update has not reported yet. Pe.Tools is still checking.",
  );
  rerender(draw("preparing", true));
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(draw("handing-off", false));
  expect(screen.getByRole("dialog").textContent).toContain(
    "Pe.Tools will close shortly so the installer can run.",
  );
});

test("a late abandoned result appears while the next update is recovering Revit", () => {
  const machine = MACHINE_SEEDS.disconnected.previous;
  const lifecycle = machine.update.lifecycle;
  if (!updateInProgress(lifecycle)) throw Error("Expected an in-progress fixture");
  const draw = (previousResults: typeof machine.update.previousResults) => (
    <InstallGate
      fixture={false}
      reading={{
        state: "ready",
        observation: {
          ...machine,
          update: {
            ...machine.update,
            previousResults,
            lifecycle: {
              ...lifecycle,
              state: "host-starting",
              dialog: "blocking",
              deadlineAtUtc: "",
              outcome: {
                status: "pending",
                evidence: {
                  kind: "attempted",
                  installation: "succeeded",
                  revitStart: "not-confirmed",
                  reopening: { verdict: "not-confirmed" },
                  restart: "succeeded",
                  reason: null,
                  closure: [],
                },
              },
            },
          },
        },
      }}
    />
  );
  const { rerender } = render(draw([]));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("status").textContent).toContain(
    "Pe.Tools is updated and ready. Checking Revit recovery.",
  );
  rerender(
    draw([
      {
        abandoned: true,
        result: {
          requestId: "earlier-update",
          version: "0.7.0",
          startedAtUtc: "",
          finishedAtUtc: "",
          source: "web",
          state: "result",
          outcome: { status: "ok", evidence: { kind: "up-to-date", closure: [], reason: null } },
        },
      },
    ]),
  );
  expect(screen.getByText("Result of the abandoned update to 0.7.0.")).toBeTruthy();
  expect(screen.getByText("Pe.Tools is updated and ready. Checking Revit recovery.")).toBeTruthy();
});

test.each(["succeeded", "failed"] as const)(
  "a fresh or reconnected surface sees %s installation evidence",
  async (installation) => {
    const machine = MACHINE_SEEDS.disconnected.previous;
    const lifecycle = machine.update.lifecycle;
    if (!updateInProgress(lifecycle)) throw Error("Expected an in-progress fixture");
    const reading = {
      state: "ready" as const,
      observation: {
        ...machine,
        update: {
          ...machine.update,
          showUpdateResult: true,
          lifecycle: {
            ...lifecycle,
            state: "result" as const,
            finishedAtUtc: new Date().toISOString(),
            outcome:
              installation === "failed"
                ? {
                    status: "failed" as const,
                    evidence: {
                      kind: "attempted" as const,
                      installation,
                      revitStart: "not-attempted" as const,
                      reopening: { verdict: "not-attempted" as const },
                      restart: "not-attempted" as const,
                      reason: "The installer could not install the update.",
                      closure: [],
                    },
                  }
                : {
                    status: "ok" as const,
                    evidence: {
                      kind: "attempted" as const,
                      installation,
                      revitStart: "not-attempted" as const,
                      reopening: { verdict: "not-attempted" as const },
                      restart: "not-attempted" as const,
                      reason: null,
                      closure: [],
                    },
                  },
          },
        },
      },
    };
    const { rerender } = render(
      <InstallGate
        reading={MACHINE_SEEDS.disconnected}
        fixture={false}
        probe={async () => "down"}
      />,
    );
    expect(screen.queryByRole("dialog")).toBeTruthy();
    rerender(<InstallGate reading={reading} fixture={false} />);
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    const line =
      installation === "succeeded"
        ? "Updated to 0.7.1."
        : "The installer could not install the update.";
    expect(screen.getByText(line)).toBeTruthy();
    cleanup();
    render(<InstallGate reading={reading} fixture={false} />);
    expect(screen.getByText(line)).toBeTruthy();
  },
);

test("probeSuccessor recognizes a new process even when the version stays the same", async () => {
  const { probeSuccessor } = await import("#/host/install");
  const answer = (response: Response | Error) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => (response instanceof Error ? Promise.reject(response) : response)),
    );
  answer(
    Response.json(
      { error: { code: "runtime.owner-mismatch", message: "Owner changed" } },
      { status: 403 },
    ),
  );
  expect(await probeSuccessor("0.7.0", 18422)).toBe("successor");
  answer(
    Response.json({ error: { code: "identity.host", message: "Invalid host" } }, { status: 403 }),
  );
  expect(await probeSuccessor("0.7.0", 18422)).toBe("down");
  answer(Response.json({ version: "0.7.1", processId: 18422 }));
  expect(await probeSuccessor("0.7.0", 18422)).toBe("successor");
  answer(Response.json({ version: "0.7.0", processId: 49313 }));
  expect(await probeSuccessor("0.7.0", 18422)).toBe("successor");
  answer(Response.json({ version: "0.7.0", processId: 18422 }));
  expect(await probeSuccessor("0.7.0", 18422)).toBe("same");
  answer(new TypeError("fetch failed"));
  expect(await probeSuccessor("0.7.0", 18422)).toBe("down");
});
