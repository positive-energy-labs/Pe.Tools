import { afterEach, expect, test, vi } from "vite-plus/test";
import { readingKey } from "@pe/agent-contracts";
import { requestHostReload } from "@pe/web-kernel/host/runtime";
import { shellReadings, type Readings } from "./resource-stream";

vi.mock("@pe/web-kernel/host/runtime", () => ({
  hostFetch: vi.fn(),
  requestHostReload: vi.fn(),
  runtimeStreamUrl: vi.fn(),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

function invalidShell() {
  let deliver: Parameters<Readings["subscribe"]>[1];
  const dirty = vi.fn();
  const unsubscribe = vi.fn();
  const { subscribe } = shellReadings({
    subscribe(_request, accept) {
      deliver = accept;
      return unsubscribe;
    },
    dirty,
  });
  return {
    dirty,
    unsubscribe,
    stop: subscribe(vi.fn()),
    fail: () =>
      deliver({ kind: "snapshot", key: readingKey({ kind: "shell" }), value: { kind: "full" } }),
  };
}

test("a burst of invalid shell snapshots preserves the delayed retry before requesting a reload", () => {
  vi.useFakeTimers();
  const shell = invalidShell();
  try {
    shell.fail();
    vi.advanceTimersByTime(500);
    shell.fail();
    expect(shell.dirty).not.toHaveBeenCalled();
    expect(requestHostReload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(shell.dirty).toHaveBeenCalledExactlyOnceWith({ kind: "shell" }, "subject");

    shell.fail();
    expect(requestHostReload).toHaveBeenCalledTimes(1);
    shell.fail();
    vi.advanceTimersByTime(10_000);
    expect(shell.dirty).toHaveBeenCalledTimes(1);
  } finally {
    shell.stop();
  }
});

test("unsubscribing cancels the shell snapshot retry", () => {
  vi.useFakeTimers();
  const shell = invalidShell();
  shell.fail();
  shell.stop();
  vi.advanceTimersByTime(1_000);
  expect(shell.unsubscribe).toHaveBeenCalledTimes(1);
  expect(shell.dirty).not.toHaveBeenCalled();
});
