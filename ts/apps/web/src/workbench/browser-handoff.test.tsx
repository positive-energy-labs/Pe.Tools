/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SessionRef } from "@pe/agent-contracts/pea-session";
import { hostFetch } from "@pe/web-kernel/host/runtime";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { BrowserHandoffControl } from "./browser-handoff";

vi.mock("@pe/web-kernel/host/runtime", () => ({ hostFetch: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

test("the original card follows its handoff ID after Pea resumes", async () => {
  vi.useFakeTimers();
  const thread = SessionRef.make("thread");
  const handoff = "10000000-0000-4000-8000-0000000000fe";
  const request = { thread, handoff, state: "the person has control", reason: "sign-in" };
  const read = vi.mocked(hostFetch);
  read.mockResolvedValueOnce(Response.json({ state: request.state, request }));
  await act(async () => {
    render(<BrowserHandoffControl run={{ thread, turn: "original" }} />);
  });
  read.mockResolvedValueOnce(Response.json({ state: "handed back" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Hand back to Pea" }));
  });
  read.mockResolvedValueOnce(Response.json({ state: "handed back", request }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(read.mock.calls.at(-1)?.[0]).toBe(
    `/pe/browser/handoff?thread=${thread}&handoff=${handoff}`,
  );
  expect(screen.getByRole("status").textContent).toBe("Browser handed back to Pea.");
});

test("the card retries a failed poll and shows closed when the restarted host answers", async () => {
  vi.useFakeTimers();
  const thread = SessionRef.make("thread");
  const request = {
    thread,
    handoff: "10000000-0000-4000-8000-0000000000fe",
    state: "the person has control",
    reason: "sign-in",
  };
  const read = vi.mocked(hostFetch);
  read.mockResolvedValueOnce(Response.json({ state: request.state, request }));
  await act(async () => {
    render(<BrowserHandoffControl run={{ thread, turn: "original" }} />);
  });
  read.mockRejectedValueOnce(Error("Host restarting"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(screen.getByRole("status").textContent).toContain("Sign in");
  read.mockResolvedValueOnce(Response.json({ state: "closed" }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(screen.getByRole("status").textContent).toContain("browser window has closed");
  expect(screen.queryByText("Host restarting")).toBeNull();
});
