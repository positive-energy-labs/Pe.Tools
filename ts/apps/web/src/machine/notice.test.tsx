// @vitest-environment jsdom
import type { RegisterRow } from "@pe/agent-contracts";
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

let take: ((row: RegisterRow) => void) | undefined;
vi.mock("./notice-follow", async (actual) => ({
  ...(await actual<typeof import("./notice-follow")>()),
  followNotices: (surface: string, use: (row: RegisterRow) => void) => {
    expect(surface).toBe("tray");
    take = use;
    return () => {
      take = undefined;
    };
  },
}));
vi.mock("#/host/pe-client", () => ({ peClient: { call: vi.fn(async () => ({ ok: true })) } }));
vi.mock("#/host/resource-stream", () => ({ followBeat: () => () => {} }));

const base = {
  group: "waits",
  revision: 1,
  where: "Claude",
  at: null,
  url: "/pea?thread=t1",
  author: null,
  basis: null,
  target: null,
  threadId: "t1",
  delivery: "terminal",
} as const;
const finished: RegisterRow = {
  ...base,
  key: "thread:t2",
  group: "unread",
  verb: "done",
  what: "pipes",
  says: "Resized **41 of 43** pipes.",
  act: { kind: "reply", threadId: "t1" },
};
const revit: RegisterRow = {
  ...base,
  act: null,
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
const show = (...rows: RegisterRow[]) => act(() => rows.forEach((row) => take?.(row)));
const card = () => screen.queryByRole("status", { name: "notice" });
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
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
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.chrome;
});

test("the mounted card listens for the native hide message", () => {
  expect(listeners.size).toBe(0);
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture />);
  expect(listeners.size).toBe(1);
  expect(postMessage).not.toHaveBeenCalled();
});

test("the tray draws a committed Register row and hands size and hide to its native window", () => {
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture={false} />);
  show(revit);
  expect(screen.getByText("1/1")).toBeTruthy();
  expect(postMessage).toHaveBeenCalledWith(expect.stringContaining('"type":"notice-card"'));
  fireEvent.click(screen.getByRole("button", { name: "dismiss" }));
  expect(card()).toBeNull();
  expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: "notice-hide" }));
});

test("the card replies through the typed thread action", () => {
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture={false} />);
  show(finished);
  expect(screen.getByRole("textbox", { name: "reply to Pea" })).toBeTruthy();
});
