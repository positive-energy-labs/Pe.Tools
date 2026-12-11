// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vite-plus/test";
import { feedDep } from "@pe/host-contracts/agent";
import { waitForAction } from "@pe/mcps/actions";
import { fakeFeed } from "./feed.test-support";
import { bindActionFeed } from "./action-feed";

const unbinders: (() => void)[] = [];
afterEach(() => {
  for (const unbind of unbinders.splice(0)) unbind();
});

const receipt = (id: string, state: "running" | "succeeded", result?: unknown) => ({
  id,
  key: "sheet.apply",
  caller: { kind: "human" as const, via: "local" as const },
  basis: null,
  target: { kind: "host" as const },
  input: {},
  steps: [],
  prepared: { state: "unprepared" as const },
  recovery: [],
  startedAt: "2026-12-08T00:00:00.000Z",
  state,
  ...(state === "succeeded" ? { result: result ?? { written: 1 } } : {}),
});

test("bindActionFeed observes terminal command facts on /feed without polling", async () => {
  const f = fakeFeed();
  let current = receipt("cmd-1", "running");
  const client = {
    response: vi.fn(async () => Response.json([current])),
  };
  unbinders.push(bindActionFeed(f.feed, client as never));

  const waiting = waitForAction("cmd-1", "", 5_000, undefined, current as never);
  await vi.waitFor(() => expect(f.sources).toHaveLength(1));
  f.source.ping(1);
  // Running and unrelated command facts do not settle the waiter.
  f.source.fact(2, {
    kind: "command",
    id: "cmd-1",
    key: "sheet.apply",
    state: "running",
    held: null,
    dep: feedDep.shell,
  });
  f.source.fact(3, {
    kind: "command",
    id: "cmd-other",
    key: "sheet.apply",
    state: "succeeded",
    held: null,
    dep: feedDep.shell,
  });

  current = receipt("cmd-1", "succeeded", { written: 4 });
  f.source.fact(4, {
    kind: "command",
    id: "cmd-1",
    key: "sheet.apply",
    state: "succeeded",
    held: null,
    dep: feedDep.shell,
  });

  const settled = await waiting;
  expect(settled).toMatchObject({ id: "cmd-1", state: "succeeded", result: { written: 4 } });
});

test("bindActionFeed re-reads receipt after a /feed gap", async () => {
  const f = fakeFeed();
  let current = receipt("cmd-gap", "running");
  const client = {
    response: vi.fn(async () => Response.json([current])),
  };
  unbinders.push(bindActionFeed(f.feed, client as never));

  const waiting = waitForAction("cmd-gap", "", 5_000, undefined, current as never);
  await vi.waitFor(() => expect(f.sources).toHaveLength(1));
  f.source.ping(1);

  current = receipt("cmd-gap", "succeeded", { recovered: true });
  f.source.gap(99);

  const settled = await waiting;
  expect(settled).toMatchObject({ id: "cmd-gap", state: "succeeded", result: { recovered: true } });
});
