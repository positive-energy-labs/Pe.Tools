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
        lifecycle: { ...lifecycle, state: "preparing" as const },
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
  expect(screen.getByRole("dialog").textContent).toContain("Waiting for Tools to restart");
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

test("a slow restart offers reload and dismiss while still looking for the host", async () => {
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
  await tick(SUCCESSOR_WAIT_MS);
  expect(screen.getByRole("dialog").textContent).toContain("Reopen Pe.Tools from the Start menu.");
  const calls = probe.mock.calls.length;
  await tick(SUCCESSOR_POLL_MS * 5);
  expect(probe).toHaveBeenCalledTimes(calls + 5);
  expect(reload).not.toHaveBeenCalled();
  act(() => screen.getByRole("button", { name: "dismiss" }).click());
  expect(screen.queryByRole("dialog")).toBeNull();
});

test.each(["done", "failed"] as const)(
  "a fresh or reconnected surface sees the %s result",
  async (state) => {
    const machine = MACHINE_SEEDS.disconnected.previous;
    const lifecycle = machine.update.lifecycle;
    if (!updateInProgress(lifecycle)) throw Error("Expected an in-progress fixture");
    const attempt = { ...lifecycle, finishedAtUtc: new Date().toISOString() };
    const reading = {
      state: "ready" as const,
      observation: {
        ...machine,
        update: {
          ...machine.update,
          showUpdateResult: true,
          lifecycle:
            state === "done"
              ? {
                  ...attempt,
                  state,
                  installation: "installed" as const,
                  restoration: "none" as const,
                }
              : {
                  ...attempt,
                  state,
                  reason: "The installer could not finish the update.",
                  closure: { closed: [], stayedOpen: [] },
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
    const text =
      state === "done" ? "Updated to 0.7.1" : "The installer could not finish the update.";
    expect(screen.getByText(text)).toBeTruthy();
    cleanup();
    render(<InstallGate reading={reading} fixture={false} />);
    await settle();
    expect(screen.getByText(text)).toBeTruthy();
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
