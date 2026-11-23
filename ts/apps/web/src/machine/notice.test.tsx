// @vitest-environment jsdom
import { noticeFeedSchema, readingFrameSchema, type NoticeRow } from "@pe/agent-contracts";
import type { NativeMessageEvent } from "@pe/host-contracts/native-adapter";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

import { MACHINE_SEEDS } from "./open-examples";

import { NoticeCard } from "./notice";

const prompt = vi.fn<(id: string, input: { text: string }) => Promise<{ turnId: string }>>();
const cancel = vi.fn<(id: string) => Promise<void>>();
vi.mock("#/workbench/provider/harness-client", async (actual) => ({
  ...(await actual<typeof import("#/workbench/provider/harness-client")>()),
  harnessClient: () => ({ prompt, cancel }),
}));

// The feed is a key on the tab's one Readings stream. Each follower is stood in as the key it
// asked for (`url` carries it) and the door its frames arrive through.
vi.mock("#/host/resource-stream", async (actual) => ({
  ...(await actual<typeof import("#/host/resource-stream")>()),
  shellReadings: () => ({
    read: () => ({
      Attention: {
        basis: { incarnation: 1, epoch: 0, rev: 1 },
        outcome: { kind: "success", value: { rows: attentionRows, disposition: {} } },
      },
    }),
    subscribe: () => () => {},
  }),
  peReadings: {
    subscribe: (request: unknown, listener: (frame: unknown) => void) => {
      streams.push({
        url: `/pe/resources?keys=${encodeURIComponent(JSON.stringify([request]))}`,
        onmessage: (message) => listener(JSON.parse(message.data)),
      });
      return () => {};
    },
    onResync: () => () => {},
    dirty: () => {},
  },
}));

const base = {
  group: "waits",
  revision: 1,
  where: "Claude",
  at: null,
  url: "/pea?thread=t1",
} as const;
const finished: NoticeRow = {
  ...base,
  key: "thread:t2",
  group: "unread",
  verb: "done",
  what: "pipes",
  says: "Resized **41 of 43** pipes.",
  act: { kind: "reply", threadId: "t1" },
};
const revit: NoticeRow = {
  ...base,
  key: "action:a3",
  group: "failed",
  verb: "failed",
  what: "revit.start",
  where: "Pea",
  says: "Revit never answered",
  url: null,
};

let postMessage: ReturnType<typeof vi.fn<(message: string) => void>>;
let listeners: Set<(event: NativeMessageEvent) => void>;
/** The host's notice feed as the card's follower sees it: each frame is the whole feed. */
let streams: { url: string; onmessage: ((m: MessageEvent<string>) => void) | null }[];
let attentionRows: NoticeRow[];
const feed = (value: unknown) => {
  attentionRows = noticeFeedSchema.safeParse(value).data?.rows ?? attentionRows;
  act(() =>
    streams.at(-1)!.onmessage?.({
      data: JSON.stringify(readingFrameSchema.parse({ kind: "snapshot", key: "k", value })),
    } as MessageEvent<string>),
  );
};
const show = (...rows: NoticeRow[]) => feed({ id: 1, tray: true, rows });
const card = () => screen.queryByRole("status", { name: "notice" });
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  streams = [];
  attentionRows = [];
  postMessage = vi.fn<(message: string) => void>();
  listeners = new Set();
  window.chrome = {
    webview: {
      postMessage,
      addEventListener: (_event, receive) => void listeners.add(receive),
      removeEventListener: (_event, receive) => void listeners.delete(receive),
    },
  };
  for (const door of [prompt, cancel]) door.mockReset();
  // A card that followed before: its first feed raises what moved, not a baseline.
  const store = new Map<string, string>([["pe.notices.card-seen", "{}"]]);
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.chrome;
});

test("the card tells the tray it can take notices only once it listens", () => {
  expect(listeners.size).toBe(0);
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture />);
  expect(listeners.size).toBe(1);
  expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: "notice-ready" }));
});

test("the card follows the feed as the tray, and a malformed feed never enters it", () => {
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture />);
  expect(new URL(streams[0]!.url, "http://host").searchParams.get("keys")).toBe(
    JSON.stringify([{ kind: "notices", as: "tray" }]),
  );
  feed({ id: 1, tray: true, rows: [{ key: "bad", revision: 1 }] });
  expect(card()).toBeNull();
  show(revit);
  expect(screen.getByText("1/1")).toBeTruthy();
});

test("a fixture card refuses to reply for Pea", () => {
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture />);
  show(finished);
  fireEvent.change(screen.getByRole("textbox", { name: "reply to Pea" }), {
    target: { value: "go" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(prompt).not.toHaveBeenCalled();
});

test("a row someone is looking at (attended) raises no card", () => {
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture />);
  show({ ...finished, attended: true });
  expect(card()).toBeNull();
});

test("a first follow records the feed and raises nothing earlier", () => {
  window.localStorage.setItem("pe.notices.card-seen", "null");
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture />);
  show(revit);
  expect(card()).toBeNull();
  show(revit, finished);
  expect(screen.getByText("1/1")).toBeTruthy();
});

test("a dismissed card does not come back from a replay of the same revision", () => {
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture />);
  show(revit);
  fireEvent.click(screen.getByRole("button", { name: "dismiss" }));
  expect(card()).toBeNull();
  show(revit);
  expect(card()).toBeNull();
  show({ ...revit, revision: 2 });
  expect(card()).not.toBeNull();
});
