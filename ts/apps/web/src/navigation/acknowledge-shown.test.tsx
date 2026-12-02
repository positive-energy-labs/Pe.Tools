// @vitest-environment jsdom
// Review probes (2026-12-01) for the transcript's read write. The page as it is at the moment of
// writing decides (geometry, visibility, cover); the observer only triggers a check. Every attempt,
// first or retry, decides afresh; a refused write re-arms; success ends it; closing cancels it.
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

// Geometry: the transcript's scroller holds y 0..600; the marker sits at `markTop`.
let markTop = 300;
const rect = (top: number, height: number) =>
  ({ top, bottom: top + height, left: 0, right: 400, width: 400, height, x: 0, y: top }) as DOMRect;
// The observer reports whatever it last sampled, or nothing at all when `silent`.
let silent = false;
const observers: (() => void)[] = [];
const fireObserver = () => observers.forEach((report) => report());

function Transcript({ run }: { run: string }) {
  const ref = useAcknowledgeShown("t", run);
  return (
    <div data-scroller style={{ overflow: "auto" }}>
      <div ref={ref} data-run-end={run} />
    </div>
  );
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
  observers.length = 0;
  answer = async () => ({ kind: "committed" });
  markTop = 300;
  silent = false;
  cut = null;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-run-end")) return rect(markTop, 1);
      if (this.hasAttribute("data-scroller")) return rect(0, 600);
      return rect(0, 768);
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly report: (entries: unknown[]) => void) {}
      observe() {
        if (silent) return;
        // A sample taken now; it goes stale as soon as the geometry moves.
        const sample = () => {
          const seen = markTop >= 0 && markTop + 1 <= 600;
          this.report([{ isIntersecting: seen, intersectionRatio: seen ? 1 : 0 }]);
        };
        observers.push(sample);
        sample();
      }
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  listeners.clear();
});

const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

test("a stale-basis refusal, then a modal and a fresh reading: the retry waits for the modal", async () => {
  answer = async () => ({ kind: "refused", reason: "stale-basis" });
  publish(1);
  render(<Transcript run="run-1" />);
  await settle();
  expect(calls).toHaveLength(1);
  const close = modal();
  answer = async () => ({ kind: "committed" });
  publish(2);
  await settle(3_000);
  expect(calls, "nothing is written while the modal covers the reply").toHaveLength(1);
  close();
  await settle(1_000);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({
    body: { reads: { Runs: { rev: 2 } }, items: [{ id: "thread:t", run: "run-1" }] },
  });
});

// Verifier repro: the retry trusted the observer's last sample after the reply left the view.
test("a reply scrolled out of view before the retry is not written", async () => {
  answer = async () => ({ kind: "refused", reason: "stale-basis" });
  publish(1);
  render(<Transcript run="run-1" />);
  await settle();
  expect(calls).toHaveLength(1);
  markTop = 900; // below the scroller and the viewport; the observer has not reported it
  answer = async () => ({ kind: "committed" });
  publish(2);
  await settle(5_000);
  expect(calls).toHaveLength(1);
});

// Verifier repro: an observer that never calls back left a visible reply unread for good.
test("with the observer silent, a fresh reading of an uncovered reply in view writes once", async () => {
  silent = true;
  render(<Transcript run="run-1" />);
  await settle();
  expect(calls).toHaveLength(0);
  publish(1);
  await settle();
  expect(calls).toHaveLength(1);
  publish(2);
  await settle(5_000);
  expect(calls).toHaveLength(1);
});

test("a scroll that brings the reply into view writes it", async () => {
  silent = true;
  markTop = 900;
  publish(1);
  render(<Transcript run="run-1" />);
  await settle();
  expect(calls).toHaveLength(0);
  markTop = 300;
  document.querySelector("[data-scroller]")!.dispatchEvent(new Event("scroll"));
  await settle();
  expect(calls).toHaveLength(1);
});

// Verifier repro: after a committed write, a delayed reading still showing the run unread wrote again.
test("success ends it: a delayed reading after the write gives no further write", async () => {
  answer = async () => ({ kind: "refused", reason: "stale-basis" });
  publish(1);
  render(<Transcript run="run-1" />);
  await settle();
  answer = async () => ({ kind: "committed" });
  await settle(1_000);
  expect(calls).toHaveLength(2);
  publish(2); // late: still shows run-1 unread
  fireObserver();
  await settle(5_000);
  expect(calls).toHaveLength(2);
});

test("a refused retry re-arms until a write lands", async () => {
  answer = async () => ({ kind: "refused", reason: "stale-basis" });
  publish(1);
  render(<Transcript run="run-1" />);
  await settle();
  await settle(1_000);
  expect(calls).toHaveLength(2);
  answer = async () => ({ kind: "committed" });
  await settle(1_000);
  expect(calls).toHaveLength(3);
  await settle(5_000);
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
  await settle(5_000);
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
