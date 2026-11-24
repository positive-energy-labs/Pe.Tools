// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { expect, test, vi } from "vite-plus/test";
import type { RegisterRow } from "@pe/agent-contracts";

import { OsNotices, setOsNotices, useThreadPresence } from "./os-notices";
const follower = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock("./notice-follow", async (actual) => ({
  ...(await actual<typeof import("./notice-follow")>()),
  followNotices: follower.start,
}));
vi.mock("#/host/resource-stream", async (actual) => ({
  ...(await actual<typeof import("#/host/resource-stream")>()),
  shellReadings: () => ({ read: () => null, subscribe: () => () => {} }),
  peReadings: { onResync: () => () => {} },
}));

/** Presence beats as the host sees them: the PUT bodies, through the real client and hostFetch. */
const beats: { thread: string | null; visible: boolean; focused: boolean }[] = [];
const recordBeats = () =>
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("/pe/notices/presence/"))
      beats.push(JSON.parse(String(init?.body)) as (typeof beats)[number]);
    return new Response('{"ok":true}', {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

test("thread presence beats on focus and every 5 seconds, and stops on route departure", async () => {
  vi.useFakeTimers();
  beats.length = 0;
  recordBeats();
  Object.defineProperty(document, "hasFocus", { configurable: true, value: () => true });
  function Surface({ thread }: { thread: string | null }) {
    useThreadPresence(thread);
    return null;
  }
  const view = render(<Surface thread="t1" />);
  expect(beats.at(-1)).toEqual({ thread: "t1", visible: true, focused: true });
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(beats.length).toBe(2);
  Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
  act(() => {
    window.dispatchEvent(new Event("blur"));
  });
  expect(beats.at(-1)).toEqual({ thread: "t1", visible: true, focused: false });
  view.rerender(<Surface thread="t2" />);
  expect(beats.at(-2)).toMatchObject({ thread: "t1", visible: false, focused: false });
  view.unmount();
  const count = beats.length;
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(beats.length).toBe(count);
  expect(beats.at(-1)).toMatchObject({ thread: "t2", visible: false, focused: false });
  vi.useRealTimers();
});

test("a down host gets at most 7 presence beats in 85 seconds, then the 5 second beat returns", async () => {
  vi.useFakeTimers();
  // The least jitter is the most attempts: the bound holds for every draw.
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  let attempts = 0;
  let down = true;
  vi.stubGlobal("fetch", async () => {
    attempts++;
    if (down) throw new TypeError("Failed to fetch");
    return new Response('{"ok":true}', {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  function Surface() {
    useThreadPresence("t1");
    return null;
  }
  const view = render(<Surface />);
  try {
    await act(() => vi.advanceTimersByTimeAsync(85_000));
    // The drive of 2026-11-12 counted 17 in this window, one every 5 s.
    expect(attempts).toBeGreaterThanOrEqual(4);
    expect(attempts).toBeLessThanOrEqual(7);
    down = false;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    attempts = 0;
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(attempts).toBe(3);
  } finally {
    view.unmount();
    random.mockRestore();
    errors.mockRestore();
    vi.useRealTimers();
  }
});

test("OS notifications are opt-in and a Register row supplies the notification", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const raised = vi.fn();
  const permission = vi.fn().mockResolvedValueOnce("denied").mockResolvedValue("granted");
  let deliver!: (row: RegisterRow) => void;
  follower.start.mockImplementation((surface, use) => {
    expect(surface).toBe("browser");
    deliver = use;
    return follower.stop;
  });
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "default";
      static async requestPermission() {
        return (this.permission = await permission());
      }
      constructor(title: string, options: NotificationOptions) {
        raised(title, options);
      }
    },
  );
  const view = render(<OsNotices />);
  try {
    expect(follower.start).not.toHaveBeenCalled();
    await act(async () => {
      expect(await setOsNotices(true)).toBe("denied");
    });
    expect(follower.start).not.toHaveBeenCalled();
    await act(async () => {
      expect(await setOsNotices(true)).toBe("on");
    });
    deliver({
      key: "thread:t1",
      group: "unread",
      revision: 1,
      verb: "done",
      what: "Pipes",
      where: "Pea",
      says: "Finished.",
      at: null,
      url: "/pea?thread=t1",
      act: { kind: "reply", threadId: "t1" },
      author: null,
      basis: null,
      target: null,
      threadId: "t1",
      delivery: "terminal",
    });
    expect(raised).toHaveBeenCalledWith("Pipes", { body: "Finished.", tag: "thread:t1" });
  } finally {
    view.unmount();
    expect(follower.stop).toHaveBeenCalled();
    localStorage.removeItem("pe.notices.os");
    vi.unstubAllGlobals();
  }
});
