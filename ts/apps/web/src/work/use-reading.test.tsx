// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vite-plus/test";
import { feedDep, feedDepSchema } from "@pe/host-contracts/agent/feed";
import { fakeFeed } from "./feed.test-support";
import { useReading } from "./use-reading";

async function mount(
  key: string | null = "document:a",
  matches?: Parameters<typeof useReading>[2],
) {
  const feed = fakeFeed();
  let answer = 1;
  const fetcher = vi.fn(async (_signal: AbortSignal) => answer++);
  const hook = renderHook(() => useReading(key, fetcher, { feed: feed.feed, ...matches }));
  if (key !== null) {
    await waitFor(() => expect(feed.sources).toHaveLength(1));
    act(() => feed.source.ping(3));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
  }
  return { feed, fetcher, reading: () => hook.result.current };
}

test("reads once, then again when the feed invalidates its key", async () => {
  const { feed, fetcher, reading } = await mount();
  expect(reading()).toMatchObject({ value: 1, error: null });

  act(() =>
    feed.source.fact(4, {
      kind: "reading",
      key: "document:b",
      dep: feedDepSchema.parse("document:b"),
    }),
  );
  act(() =>
    feed.source.fact(5, {
      kind: "work",
      key: "document:a",
      revision: 2,
      dep: feedDep.work("document:a"),
    }),
  );
  expect(fetcher).toHaveBeenCalledTimes(1);

  act(() =>
    feed.source.fact(6, {
      kind: "reading",
      key: "document:a",
      dep: feedDepSchema.parse("document:a"),
    }),
  );
  await waitFor(() => expect(reading().value).toBe(2));
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test("reads again after a feed gap", async () => {
  const { feed, reading } = await mount();
  act(() => feed.source.gap(40));
  await waitFor(() => expect(reading().value).toBe(2));
});

test("a reading can name the feed events that put it out of date", async () => {
  const { feed, fetcher, reading } = await mount("receipts", {
    matches: (event) => event.kind === "command" && event.state !== "running",
  });
  const command = {
    kind: "command",
    id: "c1",
    key: "sheet.apply",
    held: null,
    dep: feedDep.shell,
  } as const;
  act(() => feed.source.fact(4, { ...command, state: "running" }));
  expect(fetcher).toHaveBeenCalledTimes(1);
  act(() => feed.source.fact(5, { ...command, state: "succeeded" }));
  await waitFor(() => expect(reading().value).toBe(2));
});

test("a failed refresh keeps the last value and says why; a null key reads nothing", async () => {
  const { feed, fetcher, reading } = await mount();
  fetcher.mockRejectedValueOnce(Error("Revit is busy"));
  act(() =>
    feed.source.fact(4, {
      kind: "reading",
      key: "document:a",
      dep: feedDepSchema.parse("document:a"),
    }),
  );
  await waitFor(() => expect(reading().error).toBe("Revit is busy"));
  expect(reading()).toMatchObject({ value: 1, loading: false });

  const idle = await mount(null);
  expect(idle.reading()).toMatchObject({ value: undefined, loading: false });
  expect(idle.fetcher).not.toHaveBeenCalled();
  expect(idle.feed.sources).toHaveLength(0);
});
