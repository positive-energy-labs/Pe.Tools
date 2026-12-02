// @vitest-environment jsdom
// Review probes (2026-12-01) for the transcript's read write: every attempt, first or retry, checks
// the app is not covering the reply and the chat is still mounted; a refused retry re-arms; closing
// the chat cancels everything.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { useAcknowledgeShown } from "./notice-feed";

const calls: unknown[] = [];
let answer: () => Promise<{ kind: string; reason?: string }> = async () => ({ kind: "committed" });
vi.mock("#/host/pe-client", () => ({
  peClient: {
    call: (_name: string, request: unknown) => {
      calls.push(request);
      return answer();
    },
  },
}));

let cut: unknown = null;
const listeners = new Set<() => void>();
vi.mock("#/host/resource-stream", () => ({
  shellReadings: () => ({
    read: () => cut,
    latest: () => cut,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }),
}));

const row = (run: string) => ({
  key: "thread:t",
  group: "unread",
  revision: 10,
  verb: "done",
  what: "Chat",
  where: "codex",
  says: null,
  at: null,
  url: null,
  act: null,
  run,
  threadId: "t",
  delivery: "terminal",
  author: null,
  basis: null,
  target: null,
});
const publish = (rev: number, run = "run-1", seen = {}) => {
  cut = {
    Runs: {
      basis: { incarnation: 1, epoch: 1, rev },
      outcome: {
        kind: "success",
        value: { rows: [row(run)], delivered: {}, seen, delivery: { tray: false, looking: [] } },
      },
    },
  };
  for (const listener of listeners) listener();
};

function Transcript({ run }: { run: string }) {
  const ref = useAcknowledgeShown("t", run);
  return <div ref={ref} data-run-end={run} />;
}
const modal = () => {
  const overlay = document.createElement("div");
  overlay.setAttribute("data-slot", "dialog-overlay");
  document.body.append(overlay);
  return () => overlay.remove();
};

beforeEach(() => {
  vi.useFakeTimers();
  calls.length = 0;
  answer = async () => ({ kind: "committed" });
  // Every observed mark is wholly in view.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly report: (entries: unknown[]) => void) {}
      observe() {
        this.report([{ isIntersecting: true, intersectionRatio: 1 }]);
      }
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  listeners.clear();
});

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

test("a stale-basis refusal, then a modal and a fresh reading: the retry waits for the modal", async () => {
  answer = async () => ({ kind: "refused", reason: "stale-basis" });
  publish(1);
  render(<Transcript run="run-1" />);
  await settle();
  expect(calls).toHaveLength(1);
  const close = modal();
  answer = async () => ({ kind: "committed" });
  publish(2);
  await act(async () => void (await vi.advanceTimersByTimeAsync(3_000)));
  expect(calls, "nothing is written while the modal covers the reply").toHaveLength(1);
  close();
  await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({
    body: { reads: { Runs: { rev: 2 } }, items: [{ id: "thread:t", run: "run-1" }] },
  });
});

test("a refused retry re-arms until a write lands", async () => {
  answer = async () => ({ kind: "refused", reason: "stale-basis" });
  publish(1);
  render(<Transcript run="run-1" />);
  await settle();
  await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
  expect(calls).toHaveLength(2);
  answer = async () => ({ kind: "committed" });
  await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
  expect(calls).toHaveLength(3);
  publish(3, "run-1", { "thread:t": { run: "run-1", revision: 10 } });
  await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
  expect(calls, "read: no more writes").toHaveLength(3);
});

test("closing the chat while a write fails starts no timer", async () => {
  let fail: (error: Error) => void = () => {};
  answer = () => new Promise((_, reject) => (fail = reject));
  publish(1);
  const view = render(<Transcript run="run-1" />);
  await settle();
  expect(calls).toHaveLength(1);
  view.unmount();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await act(async () => fail(Error("transport closed")));
  await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
  expect(calls).toHaveLength(1);
  expect(error).not.toHaveBeenCalled();
});

test("another run's read mark does not read this run", async () => {
  publish(1, "run-b", { "thread:t": { run: "run-a", revision: 99 } });
  render(<Transcript run="run-b" />);
  await settle();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ body: { items: [{ run: "run-b", revision: 10 }] } });
});
