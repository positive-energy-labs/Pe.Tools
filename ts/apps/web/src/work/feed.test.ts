import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { createBrowserHistory } from "@tanstack/react-router";
import { documentKeySchema, feedDep, type FeedFact } from "@pe/host-contracts/agent";
import { FeedClient } from "./feed";
import { fakeFeed } from "./feed.test-support";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const edit = (revision: number) =>
  ({
    kind: "work",
    key: "fans/workspace:a",
    revision,
    dep: feedDep.work("fans/workspace:a"),
  }) as const;

test("every subscriber shares one stream and hears each fact once, in order", () => {
  const { feed, sources } = fakeFeed();
  const first: FeedFact[] = [];
  const second: number[] = [];
  feed.subscribe({ fact: (fact) => first.push(fact) });
  feed.subscribe({ fact: (fact) => second.push(fact.seq) });
  expect(sources).toHaveLength(1);
  expect(sources[0]!.after).toBeNull();

  sources[0]!.ping(4);
  sources[0]!.fact(5, edit(1));
  sources[0]!.fact(5, edit(1));
  sources[0]!.fact(6, {
    kind: "reading",
    key: "document:a",
    dep: feedDep.document(documentKeySchema.parse("a")),
  });

  expect(first).toEqual([
    { seq: 5, event: edit(1) },
    {
      seq: 6,
      event: {
        kind: "reading",
        key: "document:a",
        dep: feedDep.document(documentKeySchema.parse("a")),
      },
    },
  ]);
  expect(second).toEqual([5, 6]);
  expect(feed.seq).toBe(6);
});

test("a lost stream reconnects after a backoff and resumes after the last seq seen", () => {
  const delays: number[] = [];
  const { feed, sources } = fakeFeed((attempt) => (delays.push(attempt), 1000 * attempt));
  const seen: number[] = [];
  const gap = vi.fn();
  feed.subscribe({ fact: (fact) => seen.push(fact.seq), gap });
  sources[0]!.ping(2);
  sources[0]!.fact(3, edit(1));

  sources[0]!.fail();
  expect(sources[0]!.closed).toBe(true);
  vi.advanceTimersByTime(999);
  expect(sources).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(sources[1]!.after).toBe(3);

  // A second failure before the stream is live waits longer; a live stream resets the count.
  sources[1]!.fail();
  vi.advanceTimersByTime(2000);
  sources[2]!.ping(3);
  sources[2]!.fact(4, edit(2));
  sources[2]!.fail();
  vi.advanceTimersByTime(1000);

  expect(delays).toEqual([1, 2, 1]);
  expect(sources[3]!.after).toBe(4);
  expect(seen).toEqual([3, 4]);
  expect(gap).not.toHaveBeenCalled();
});

test("a gap frame tells every subscriber and moves the cursor to the host's last seq", () => {
  const { feed, sources } = fakeFeed();
  const gap = vi.fn();
  const seen: number[] = [];
  feed.subscribe({ gap, fact: (fact) => seen.push(fact.seq) });
  const source = sources[0]!;
  source.ping(2);
  source.gap(90);
  expect(gap).toHaveBeenCalledTimes(1);
  expect(feed.seq).toBe(90);
  source.fact(91, edit(7));
  expect(seen).toEqual([91]);
});

test("host-restart gap resets the cursor to a lower seq so subsequent facts are not dropped (M32)", () => {
  const { feed, sources } = fakeFeed(() => 1000);
  const gap = vi.fn();
  const seen: number[] = [];
  feed.subscribe({ gap, fact: (fact) => seen.push(fact.seq) });
  sources[0]!.ping(50);
  expect(feed.seq).toBe(50);

  sources[0]!.fail();
  vi.advanceTimersByTime(1000);
  sources[1]!.gap(2);
  expect(gap).toHaveBeenCalledTimes(1);
  expect(feed.seq).toBe(2);

  sources[1]!.fact(3, edit(1));
  expect(seen).toEqual([3]);
  expect(feed.seq).toBe(3);
});

test("ready waits for the stream to be live; a stream that could not open reports a gap once it does", async () => {
  const { feed, sources } = fakeFeed(() => 1000);
  const gap = vi.fn();
  feed.subscribe({ gap });
  let ready = false;
  void feed.ready().then(() => (ready = true));
  await Promise.resolve();
  expect(ready).toBe(false);

  // The host is down: readers stop waiting, and what they read now may predate the stream.
  sources[0]!.fail();
  await Promise.resolve();
  expect(ready).toBe(true);
  vi.advanceTimersByTime(1000);
  sources[1]!.ping(12);
  expect(gap).toHaveBeenCalledTimes(1);
  await expect(feed.ready()).resolves.toBeUndefined();
});

test("the stream closes with its last subscriber and the next one resumes from the cursor", () => {
  const { feed, sources } = fakeFeed();
  const leave = feed.subscribe({});
  sources[0]!.ping(7);
  leave();
  expect(sources[0]!.closed).toBe(true);
  feed.subscribe({});
  expect(sources[1]!.after).toBe(7);
});

test("fixture mode makes stream subscription a quiet no-op and resolves ready without throwing", async () => {
  vi.stubGlobal("window", { location: { href: "http://127.0.0.1/fans?fixture=scene" } });
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const client = new FeedClient();
  const leave = client.subscribe({});
  await expect(client.ready()).resolves.toBeUndefined();
  expect(client.seq).toBeNull();
  leave();
});

test("leaving a fixture URL via navigation re-evaluates fixture mode and opens the stream", () => {
  const listeners = new Map<string, Set<() => void>>();
  const loc = { href: "http://127.0.0.1/fans?fixture=scene" };
  vi.stubGlobal("window", {
    location: loc,
    addEventListener(type: string, fn: () => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
  });
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });

  const { feed, sources } = fakeFeed();
  const gap = vi.fn();
  const leave = feed.subscribe({ gap });
  expect(sources).toHaveLength(0);

  // Navigate off the fixture route to a live route without unsubscribing.
  loc.href = "http://127.0.0.1/fans";
  for (const fn of listeners.get("popstate") ?? []) fn();

  expect(sources).toHaveLength(1);
  sources[0]!.ping(4);
  expect(gap).toHaveBeenCalledTimes(1);
  leave();
});

test("pushing a live URL via router history opens the stream and returning to a fixture closes it", () => {
  const listeners = new Map<string, Set<() => void>>();
  const url = new URL("http://127.0.0.1/fans?fixture=scene");
  const location = {
    get href() {
      return url.href;
    },
    get pathname() {
      return url.pathname;
    },
    get search() {
      return url.search;
    },
    get hash() {
      return url.hash;
    },
  };
  let historyState: unknown = { __TSR_index: 0 };
  const updateUrl = (next: string | URL | null | undefined) => {
    if (next == null) return;
    const resolved = new URL(String(next), url.origin);
    url.pathname = resolved.pathname;
    url.search = resolved.search;
    url.hash = resolved.hash;
  };
  const fakeWindow = {
    location,
    history: {
      get state() {
        return historyState;
      },
      pushState(state: unknown, _unused: string, next?: string | URL | null) {
        historyState = state;
        updateUrl(next);
      },
      replaceState(state: unknown, _unused: string, next?: string | URL | null) {
        historyState = state;
        updateUrl(next);
      },
    },
    addEventListener(type: string, fn: () => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
  };
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });

  const history = createBrowserHistory({ window: fakeWindow as unknown as Window });
  const { feed, sources } = fakeFeed();
  const unbind = feed.bindAddress(history);
  const gap = vi.fn();
  const leave = feed.subscribe({ gap });
  expect(sources).toHaveLength(0);

  // Client-side push off the fixture route opens the shared stream.
  history.push("/fans");
  expect(sources).toHaveLength(1);
  sources[0]!.ping(9);
  expect(gap).toHaveBeenCalledTimes(1);

  // Pushing back onto a fixture route releases the live stream.
  history.push("/fans?fixture=scene");
  expect(sources[0]!.closed).toBe(true);

  leave();
  unbind();
  history.destroy();
});
