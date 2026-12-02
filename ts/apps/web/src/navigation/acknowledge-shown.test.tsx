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

// The engine numbers a chat's runs; here "run-a" came before "run-b".
const ordinals: Record<string, number> = { "run-1": 1, "run-a": 1, "run-b": 2 };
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
  run: { id: run, ordinal: ordinals[run]! },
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

// Geometry: the transcript's scroller's border box is y 0..600 by x 0..400; its visible client
// area is `client` (a horizontal scrollbar takes its foot). The marker sits at `markTop`, `markSize`.
let markTop = 300;
let markSize = { width: 400, height: 1 };
let client = { height: 600, width: 400 };
const rect = (top: number, height: number, width = 400) =>
  ({ top, bottom: top + height, left: 0, right: width, width, height, x: 0, y: top }) as DOMRect;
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
  markSize = { width: 400, height: 1 };
  client = { height: 600, width: 400 };
  silent = false;
  cut = null;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-run-end")) return rect(markTop, markSize.height, markSize.width);
      if (this.hasAttribute("data-scroller")) return rect(0, 600);
      return rect(0, 768);
    },
  );
  const scrollerOr = (fallback: number, value: () => number) =>
    function (this: Element) {
      return this.hasAttribute("data-scroller") ? value() : fallback;
    };
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(
    scrollerOr(768, () => client.height),
  );
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(
    scrollerOr(1024, () => client.width),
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
  publish(1, "run-b", { "thread:t": { run: "run-a", ordinal: 1 } });
  render(<Transcript run="run-b" />);
  await settle();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ body: { items: [{ run: "run-b", revision: 10 }] } });
});

// Verifier repros (34deb923): a marker with no area in one dimension cannot have been seen.
test.each([
  { width: 100, height: 0 },
  { width: 0, height: 1 },
])("a %o marker is never read", async (size) => {
  markSize = size;
  publish(1);
  render(<Transcript run="run-1" />);
  await settle();
  fireObserver();
  publish(2);
  await settle(3_000);
  expect(calls).toHaveLength(0);
});

// Verifier repro (34deb923): inside the scroller's border box but under its scrollbar, outside the
// area that actually shows content.
test("a marker under the scroller's scrollbar is not read", async () => {
  client = { height: 584, width: 400 };
  markTop = 590;
  publish(1);
  render(<Transcript run="run-1" />);
  await settle();
  publish(2);
  await settle(3_000);
  expect(calls).toHaveLength(0);
});

test("polling under a dialog stops once another window has read the run", async () => {
  publish(1);
  const close = modal();
  render(<Transcript run="run-1" />);
  await settle(1_000);
  expect(calls).toHaveLength(0);
  const timers = vi.getTimerCount();
  publish(2, "run-1", { "thread:t": { run: "run-1", ordinal: 1 } });
  await settle(1_000);
  expect(vi.getTimerCount(), "no timer left").toBeLessThan(timers);
  await settle(5_000);
  close();
  await settle(1_000);
  expect(calls).toHaveLength(0);
});
