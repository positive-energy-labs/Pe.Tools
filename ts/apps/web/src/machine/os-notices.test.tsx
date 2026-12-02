// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { shellActSchema, type RegisterRow } from "@pe/agent-contracts";
import { createMemoryHistory } from "@tanstack/react-router";

import { OsNotices, setOsNotices, useThreadPresence } from "./os-notices";
import { noticeRegister } from "./notice-register.test-support";

let register: ReturnType<typeof noticeRegister>;
vi.mock("#/host/resource-stream", async (actual) => ({
  ...(await actual<typeof import("#/host/resource-stream")>()),
  shellReadings: () => ({ read: register.read, subscribe: register.subscribe }),
  peReadings: { onResync: () => () => {} },
}));
beforeEach(() => {
  register = noticeRegister();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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
  vi.mocked(document.hasFocus).mockReturnValue(true);
  function Surface({ thread }: { thread: string | null }) {
    useThreadPresence(thread);
    return null;
  }
  const view = render(<Surface thread="t1" />);
  expect(beats.at(-1)).toEqual({ thread: "t1", visible: true, focused: true });
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(beats.length).toBe(2);
  vi.mocked(document.hasFocus).mockReturnValue(false);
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

const row: RegisterRow = {
  key: "thread:t1",
  group: "unread",
  revision: 1,
  verb: "done",
  what: "Pipes",
  where: "Assistant",
  says: "Finished.",
  at: null,
  url: "/pea?thread=t1",
  act: { kind: "reply", threadId: "t1" },
  author: null,
  basis: null,
  target: null,
  threadId: "t1",
  delivery: "terminal",
};

function fakeNotifications() {
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) =>
    Response.json(register.act(shellActSchema.parse(JSON.parse(String(init?.body))))),
  );
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const raised = vi.fn();
  const permission = vi.fn().mockResolvedValueOnce("denied").mockResolvedValue("granted");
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
  return raised;
}

test("OS delivery starts only after the browser grants opt-in", async () => {
  const raised = fakeNotifications();
  render(<OsNotices history={createMemoryHistory({ initialEntries: ["/pea"] })} />);
  const publish = () => act(async () => void register.publish([row], false));
  await publish();
  expect(raised).not.toHaveBeenCalled();
  await act(async () => expect(await setOsNotices(true)).toBe("denied"));
  await publish();
  expect(raised).not.toHaveBeenCalled();
  await act(async () => expect(await setOsNotices(true)).toBe("on"));
  await act(async () => void register.publish([], false));
  await publish();
  await waitFor(() =>
    expect(raised).toHaveBeenCalledExactlyOnceWith("Pipes", { body: "Finished.", tag: row.key }),
  );
});

test("mounted OS followers defer to the tray and attended threads, then claim delivery once", async () => {
  const raised = fakeNotifications();
  const history = createMemoryHistory({ initialEntries: ["/pea"] });
  render(
    <>
      <OsNotices history={history} />
      <OsNotices history={history} />
    </>,
  );
  await act(async () => expect(await setOsNotices(true)).toBe("denied"));
  await act(async () => expect(await setOsNotices(true)).toBe("on"));
  await act(async () => void register.publish([row], true));
  await act(async () => void register.publish([row], false, ["t1"]));
  expect(raised).not.toHaveBeenCalled();
  await act(async () => void register.publish([row], false));
  await waitFor(() => expect(raised).toHaveBeenCalledTimes(1));
  await act(async () => void register.publish([], false));
  await act(async () => void register.publish([row], false));
  expect(raised).toHaveBeenCalledTimes(1);
  expect(register.read().Runs.outcome).toMatchObject({
    value: { delivered: { [row.key]: row.revision }, seen: {} },
  });
});

test("a second notification click retires the first before either acknowledgment finishes", async () => {
  fakeNotifications();
  vi.spyOn(window, "focus").mockImplementation(() => {});
  const clicks: Array<() => void> = [];
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      onclick: (() => void) | null = null;
      constructor() {
        clicks.push(() => this.onclick?.());
      }
      close() {}
    },
  );
  const send = globalThis.fetch;
  const pending: Array<() => void> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const act = shellActSchema.parse(JSON.parse(String(init?.body)));
    if (act.kind === "see" && act.mark === "seen")
      await new Promise<void>((resolve) => pending.push(resolve));
    return send(input, init);
  });
  await setOsNotices(true);
  const history = createMemoryHistory({ initialEntries: ["/pea"] });
  render(<OsNotices history={history} />);
  const path = window.location.pathname + window.location.search;
  window.history.replaceState(null, "", path);
  await act(
    async () =>
      void register.publish(
        [
          { ...row, url: path + "#old" },
          { ...row, key: "run:new", threadId: "t2", url: path + "#new" },
        ],
        false,
      ),
  );
  await waitFor(() => expect(clicks).toHaveLength(2));
  clicks[0]!();
  clicks[1]!();
  await waitFor(() => expect(pending).toHaveLength(2));
  await act(async () => pending[0]!());
  expect(window.location.hash).toBe("");
  await act(async () => pending[1]!());
  await waitFor(() => expect(window.location.hash).toBe("#new"));
  window.history.replaceState(null, "", path);
});
