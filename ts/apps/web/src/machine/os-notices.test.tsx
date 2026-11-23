// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { readingFrameSchema, type NoticeRow } from "@pe/agent-contracts";
import {
  shellActSchema,
  type ShellAttention,
} from "../../../../packages/agent-contracts/src/shell-state.ts";

import { OsNotices, setOsNotices, useThreadPresence } from "./os-notices";
// The feed is a key on the tab's one Readings stream. Each follower is stood in as the key it
// asked for (`url` carries it) and the door its frames arrive through.
vi.mock("#/host/resource-stream", async (actual) => ({
  ...(await actual<typeof import("#/host/resource-stream")>()),
  shellReadings: () => ({
    read: () => ({
      Attention: {
        basis: attentionBasis(),
        outcome: { kind: "success", value: { rows, disposition } },
      },
      Threads: { basis: attentionBasis() },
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

/** The host's `notices` Reading as each follower sees it: real Reading frames on the stood-in stream. */
const streams: { url: string; onmessage: ((m: MessageEvent<string>) => void) | null }[] = [];
const send = (frame: unknown) =>
  act(async () =>
    streams.at(-1)!.onmessage?.({
      data: JSON.stringify(readingFrameSchema.parse(frame)),
    } as MessageEvent<string>),
  );
const row = (key: string): NoticeRow => ({
  key,
  group: "unread",
  revision: 1,
  verb: "done",
  what: "pipes",
  where: "Claude",
  says: "Resized 41 of 43.",
  at: null,
  url: "/pea?thread=t1",
  act: { kind: "reply", threadId: "t1" },
});
/** The feed so far: each frame carries all of it, as the host sends it. */
let rows: NoticeRow[] = [];
let present = false;
let disposition: ShellAttention["disposition"];
let revision = 1;
const attentionBasis = () => ({ incarnation: 1, epoch: 0, rev: revision });
const snapshot = () => ({ kind: "snapshot", key: "k", value: { id: 1, tray: present, rows } });
const item = (key: string) => {
  rows = [...rows, row(key)];
  return send(snapshot());
};
const tray = (on: boolean) => {
  present = on;
  return send(snapshot());
};

const raised: { title: string; options: NotificationOptions }[] = [];
let permission: NotificationPermission;

beforeEach(() => {
  streams.length = 0;
  raised.length = 0;
  rows = [];
  disposition = {};
  revision = 1;
  present = false;
  permission = "granted";
  Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const act = shellActSchema.parse(JSON.parse(String(init?.body)));
    if (act.kind !== "dispose-notice" || act.reads.Attention?.rev !== revision)
      return Response.json({ kind: "refused", reason: "stale-basis" });
    for (const { id, revision } of act.items) disposition[id] = { kind: "ack", revision };
    revision++;
    const stamp = attentionBasis();
    return Response.json({
      kind: "committed",
      bases: {
        Machine: stamp,
        Inventory: stamp,
        Places: stamp,
        Attention: stamp,
        Threads: stamp,
      },
    });
  });
  // A surface that followed before: its first feed raises what moved, not a baseline.
  const store = new Map<string, string>([["pe.notices.os-seen", "{}"]]);
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    },
  });
  vi.stubGlobal(
    "Notification",
    class {
      static get permission() {
        return permission;
      }
      static requestPermission = async () => permission;
      onclick: (() => void) | null = null;
      constructor(title: string, options: NotificationOptions) {
        raised.push({ title, options });
      }
      close() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
  history.replaceState(null, "", "/");
});

test("nothing follows until the person opts in, and denial leaves it off", async () => {
  render(<OsNotices />);
  expect(streams).toHaveLength(0);
  permission = "denied";
  expect(await setOsNotices(true)).toBe("denied");
  expect(streams).toHaveLength(0);
  permission = "granted";
  await act(async () => void (await setOsNotices(true)));
  expect(streams).toHaveLength(1);
  expect(new URL(streams[0]!.url, "http://host").searchParams.get("keys")).toBe(
    JSON.stringify([{ kind: "notices" }]),
  );
});

test("a moved feed row becomes an OS notification only while no tray follows, once", async () => {
  render(<OsNotices />);
  await act(async () => void (await setOsNotices(true)));
  await tray(true);
  await item("n1");
  expect(raised).toEqual([]);
  await tray(false);
  await item("n2");
  expect(raised).toHaveLength(1);
  expect(raised[0]).toMatchObject({
    title: "pipes",
    options: { body: "Resized 41 of 43.", tag: "n2" },
  });
  // The same feed again (a reconnect, a rebuild) raises nothing: no row moved.
  await send(snapshot());
  expect(raised).toHaveLength(1);
});

test("the thread the window is showing and focused on raises nothing", async () => {
  Object.defineProperty(document, "hasFocus", { configurable: true, value: () => true });
  history.replaceState(null, "", "/pea?thread=t1");
  render(<OsNotices />);
  await act(async () => void (await setOsNotices(true)));
  await item("n1");
  expect(raised).toEqual([]);
});

test("two windows announce only the notice that wins host acknowledgement", async () => {
  render(
    <>
      <OsNotices />
      <OsNotices />
    </>,
  );
  await act(async () => {
    await setOsNotices(true);
  });
  expect(streams).toHaveLength(2);
  rows = [row("same-turn")];
  await act(async () => {
    for (const stream of streams)
      stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify(snapshot()) }));
  });
  expect(raised).toHaveLength(1);
  expect(disposition["same-turn"]).toEqual({ kind: "ack", revision: 1 });
});
