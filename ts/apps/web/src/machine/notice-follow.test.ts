import { expect, test, vi } from "vite-plus/test";
import type { RegisterRow } from "@pe/agent-contracts";
import { createShellState, type ShellState } from "../../../host/src/shell-state.ts";
import { followNotices } from "./notice-follow";

let shell: ShellState;
vi.mock("#/host/resource-stream", () => ({
  shellReadings: () => ({ read: shell.read, subscribe: shell.subscribe }),
}));
vi.mock("#/host/pe-client", () => ({
  peClient: {
    call: async (_: string, { body }: { body: Parameters<ShellState["act"]>[0] }) =>
      shell.act(body),
  },
}));

const row: RegisterRow = {
  key: "action:run",
  revision: 9,
  group: "unread",
  delivery: "terminal",
  verb: "done",
  what: "Saved",
  where: "Model",
  says: null,
  at: null,
  url: "/settings",
  threadId: "typed-thread",
  act: null,
  author: null,
  basis: null,
  target: null,
};

test("two tray followers observe each id and revision once, including after reconnect", async () => {
  shell = createShellState({
    incarnation: 1,
    initial: {
      places: { places: [] },
      delivered: {},
      seen: {},
      selected: null,
      lineage: {},
    },
    persist() {},
  });
  const first = vi.fn();
  const second = vi.fn();
  const stopFirst = followNotices("tray", first);
  const stopSecond = followNotices("tray", second);
  const publish = (rows: RegisterRow[], looking: string[] = []) =>
    shell.project({
      rows,
      directory: [],
      delivery: { tray: true, looking },
    });
  try {
    publish([row, { ...row, key: "working", delivery: "quiet" }]);
    await vi.waitFor(() => expect(first.mock.calls.length + second.mock.calls.length).toBe(1));
    publish([]);
    publish([row]);
    const stopAgain = followNotices("tray", second);
    try {
      await Promise.resolve();
      expect(first.mock.calls.length + second.mock.calls.length).toBe(1);
      publish([{ ...row, revision: 10 }]);
      await vi.waitFor(() => expect(first.mock.calls.length + second.mock.calls.length).toBe(2));
      publish([{ ...row, revision: 11 }], ["typed-thread"]);
      expect(shell.read().Runs.outcome).toMatchObject({
        value: { delivered: { "action:run": 10 } },
      });
      await Promise.resolve();
      expect(first.mock.calls.length + second.mock.calls.length).toBe(2);
      publish([{ ...row, revision: 11 }]);
      await vi.waitFor(() => expect(first.mock.calls.length + second.mock.calls.length).toBe(3));
      expect(shell.read().Runs.outcome).toMatchObject({
        value: { delivered: { "action:run": 11 } },
      });
      expect(shell.read().Runs.outcome).not.toMatchObject({
        value: { seen: { "action:run": 11 } },
      });
    } finally {
      stopAgain();
    }
  } finally {
    stopFirst();
    stopSecond();
  }
});

// Verifier repros (f59108a1, b75ddff5): the sender left `run` out, so the host refused finished-run
// deliveries as missing; two runs ending at the same moment shared one delivery mark; and a mark
// each run overwrote let an older run, published again, notify a second time. Two completed runs in
// one chat with identical end times, published one at a time, then each republished: each notice
// renders once, and the mark holds the furthest run.
test("each finished run in a chat delivers once, whatever order it is published in", async () => {
  shell = createShellState({
    incarnation: 1,
    initial: { places: { places: [] }, delivered: {}, seen: {}, selected: null, lineage: {} },
    persist() {},
  });
  const shown = vi.fn();
  const stop = followNotices("tray", shown);
  const finished = (id: string, ordinal: number): RegisterRow => ({
    ...row,
    key: "thread:chat",
    threadId: "chat",
    run: { id, ordinal },
    revision: 500,
    what: "Size the ducts",
    act: { kind: "reply", threadId: "chat" },
  });
  const older = finished("u1", 1);
  const newer = finished("u2", 2);
  const publish = (rows: RegisterRow[]) =>
    shell.project({ rows, directory: [], delivery: { tray: true, looking: [] } });
  const settle = () => new Promise((done) => setTimeout(done, 50));
  try {
    publish([older]);
    await vi.waitFor(() => expect(shown).toHaveBeenCalledTimes(1));
    publish([newer]);
    await vi.waitFor(() => expect(shown).toHaveBeenCalledTimes(2));
    publish([older]);
    await settle();
    publish([newer]);
    await settle();
    expect(shown.mock.calls.map(([delivered]) => (delivered as RegisterRow).run?.id)).toEqual([
      "u1",
      "u2",
    ]);
    expect(shell.read().Runs.outcome).toMatchObject({
      value: { delivered: { "thread:chat": { run: "u2", ordinal: 2 } } },
    });
  } finally {
    stop();
  }
});
