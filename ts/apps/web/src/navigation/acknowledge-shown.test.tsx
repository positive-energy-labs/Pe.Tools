// @vitest-environment jsdom
// The transcript's one writer of read replies. The page as it is at the moment of writing decides
// (geometry, visibility, cover), and a chat is read through its unread reply only once that
// reply's end was seen.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { useAcknowledgeShown } from "./notice-feed";

const calls: { body: { kind: string; thread: string; through: number } }[] = [];
let answer: () => Promise<unknown> = async () => ({ kind: "committed" });
vi.mock("#/host/pe-client", () => ({
  peClient: {
    call: (_name: string, request: (typeof calls)[number]) => {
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

/** The host's reading: chat t's unread reply, if any: its run and the engine's number for it. */
const publish = (run?: string, ordinal = 2) => {
  cut = {
    Runs: {
      basis: { incarnation: 1, epoch: 1, rev: calls.length + 1 },
      outcome: {
        kind: "success",
        value: {
          rows: [],
          seen: {},
          replies: run
            ? [{ threadId: "t", run, ordinal, at: 1, what: "Chat", says: null, url: null }]
            : [],
          unreadChats: run ? 1 : 0,
          delivery: { tray: false, looking: [] },
        },
      },
    },
  };
  for (const listener of listeners) listener();
};

// Geometry: the transcript's scroller's border box is y 0..600 by x 0..400; its visible client
// area is `client` (a horizontal scrollbar takes its foot). Run "run-a" is an earlier moment whose
// box ends at `earlierBottom`; the end mark for the latest finished run sits at `markTop`.
let markTop = 300;
let earlierBottom = 900;
let markSize = { width: 400, height: 1 };
let client = { height: 600, width: 400 };
const rect = (top: number, height: number, width = 400) =>
  ({ top, bottom: top + height, left: 0, right: width, width, height, x: 0, y: top }) as DOMRect;

function Transcript() {
  const ref = useAcknowledgeShown("t");
  return (
    <div data-scroller style={{ overflow: "auto" }}>
      <section data-turn="run-a" />
      <div ref={ref} data-mark data-run-end="run-b" />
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
  answer = async () => ({ kind: "committed" });
  markTop = 300;
  earlierBottom = 900;
  markSize = { width: 400, height: 1 };
  client = { height: 600, width: 400 };
  cut = null;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-mark")) return rect(markTop, markSize.height, markSize.width);
      if (this.hasAttribute("data-turn")) return rect(earlierBottom - 200, 200);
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
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  listeners.clear();
});

const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const throughs = () => calls.map(({ body }) => body.through);
const scroll = () => document.querySelector("[data-scroller]")!.dispatchEvent(new Event("scroll"));

// Required: opening the chat reads it through the reply seen, and nothing it has not seen.
test("opening the chat reads it through the reply whose end is in view", async () => {
  publish("run-b", 2);
  render(<Transcript />);
  await settle();
  expect(calls[0]?.body).toEqual({ kind: "read-replies", reads: {}, thread: "t", through: 2 });
});

test("a reply that ends at an earlier moment is read once that moment's end is in view", async () => {
  publish("run-a", 1);
  render(<Transcript />);
  await settle(3_000);
  expect(calls, "run-a's end is below the scroller: still unread").toHaveLength(0);
  earlierBottom = 500;
  scroll();
  await settle();
  expect(throughs()).toEqual([1]);
});

test("a reply the transcript has not drawn is never read", async () => {
  publish("run-x", 3);
  render(<Transcript />);
  await settle(3_000);
  expect(calls).toHaveLength(0);
});

test("a modal over the reply holds the write until it closes; the poll then writes once", async () => {
  publish("run-b", 2);
  const close = modal();
  render(<Transcript />);
  await settle(3_000);
  expect(calls, "nothing is written while the modal covers the reply").toHaveLength(0);
  close();
  await settle(1_000);
  expect(throughs()).toEqual([2]);
  // The host's reading has not dropped it yet: this mount does not send it again.
  await settle(5_000);
  expect(calls).toHaveLength(1);
});

test("a reply scrolled out of view is not written; scrolling it in writes it", async () => {
  markTop = 900;
  publish("run-b", 2);
  render(<Transcript />);
  await settle(3_000);
  expect(calls).toHaveLength(0);
  markTop = 300;
  scroll();
  await settle();
  expect(throughs()).toEqual([2]);
});

test("a failed write retries on the next check; closing the chat stops it", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  answer = async () => Promise.reject(Error("transport closed"));
  publish("run-b", 2);
  const view = render(<Transcript />);
  await settle();
  await settle(1_000);
  expect(calls).toHaveLength(2);
  view.unmount();
  await settle(5_000);
  expect(calls).toHaveLength(2);
  expect(error).toHaveBeenCalled();
});

// Verifier repros (34deb923): a marker with no area in one dimension cannot have been seen.
test.each([
  { width: 100, height: 0 },
  { width: 0, height: 1 },
])("a %o marker is never read", async (size) => {
  markSize = size;
  publish("run-b", 2);
  render(<Transcript />);
  await settle(3_000);
  expect(calls).toHaveLength(0);
});

// Verifier repro (34deb923): inside the scroller's border box but under its scrollbar, outside the
// area that actually shows content.
test("a marker under the scroller's scrollbar is not read", async () => {
  client = { height: 584, width: 400 };
  markTop = 590;
  publish("run-b", 2);
  render(<Transcript />);
  await settle(3_000);
  expect(calls).toHaveLength(0);
});
