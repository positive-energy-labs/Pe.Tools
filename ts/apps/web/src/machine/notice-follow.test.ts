import { expect, test, vi } from "vite-plus/test";
import type { RegisterRow } from "@pe/agent-contracts";
import type { ChatReplyView } from "../../../host/src/replies.ts";
import { chatView, noticeRegister, run } from "./notice-register.test-support";
import { followNotices, type Due } from "./notice-follow";

let shell: ReturnType<typeof noticeRegister>;
vi.mock("#/host/resource-stream", () => ({
  shellReadings: () => ({ read: shell.read, subscribe: shell.subscribe }),
}));
vi.mock("#/host/pe-client", () => ({
  peClient: {
    call: async (_: string, { body }: { body: Parameters<typeof shell.act>[0] }) => shell.act(body),
  },
}));

const row: RegisterRow = {
  key: "action:run",
  revision: 9,
  group: "failed",
  delivery: "terminal",
  verb: "failed",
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
const chat = (runs: ChatReplyView["runs"]) =>
  chatView("chat", runs, "Size the risers", "/chat?thread=chat");
const ids = (spy: { mock: { calls: [Due][] } }) => spy.mock.calls.map(([due]) => due.notice.id);
const unread = () =>
  (shell.read().Runs.outcome as { value: { replies: { run: string }[] } }).value.replies.map(
    ({ run }) => run,
  );

test("a surface pops what appears while it is connected, once, and writes nothing", async () => {
  shell = noticeRegister();
  const act = vi.spyOn(shell, "act");
  shell.publish([{ ...row, key: "before" }], true);
  const shown = vi.fn<(due: Due) => void>();
  const stop = followNotices("tray", shown);
  try {
    // What was already unread when the surface connected is its baseline: no pop-up.
    expect(shown).not.toHaveBeenCalled();
    shell.publish([row, { ...row, key: "working", delivery: "quiet" }], true);
    shell.publish([row], true);
    expect(ids(shown)).toEqual(["action:run"]);
    shell.publish([{ ...row, revision: 10 }], true, ["typed-thread"]);
    expect(ids(shown)).toEqual(["action:run"]);
    shell.publish([{ ...row, revision: 11 }], false);
    expect(ids(shown)).toEqual(["action:run"]);
    expect(act).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

// A chat is one unread entry, its latest reply, keyed by chat and run number: each new reply pops
// once, and the reply it replaces never pops again.
test("each new reply of a chat pops once, keyed by the chat and its run number", () => {
  shell = noticeRegister();
  const shown = vi.fn<(due: Due) => void>();
  const stop = followNotices("tray", shown);
  try {
    shell.publish([], true, [], [chat([run("a", 1)])]);
    shell.publish([], true, [], [chat([run("a", 1, 100, "A done")])]);
    shell.publish([], true, [], [chat([run("a", 1, 100, "A done"), run("b", 2, 200, "B done")])]);
    shell.publish([], true, [], [chat([run("a", 1, 100, "A done"), run("b", 2, 200, "B done")])]);
    expect(ids(shown)).toEqual(["thread:chat#a", "thread:chat#b"]);
    expect(unread()).toEqual(["b"]);
  } finally {
    stop();
  }
});

// Repro: two surfaces raced one delivered mark, so whichever lost showed nothing. Now each reads
// the same host list; each may pop once, and reading on one clears it for both.
test("two surfaces see the same unread chat, and a card reads the chat through its run", async () => {
  shell = noticeRegister();
  const tray = vi.fn<(due: Due) => void>();
  const panel = vi.fn<(due: Due) => void>();
  const stops = [followNotices("tray", tray), followNotices("tray", panel)];
  const both = chat([run("a", 1, 100, "A done"), run("b", 2, 200, "B done")]);
  try {
    shell.publish([], true, [], [chat([])]);
    shell.publish([], true, [], [both]);
    expect(ids(tray)).toEqual(["thread:chat#b"]);
    expect(ids(panel)).toEqual(ids(tray));
    expect(tray.mock.calls[0]![0].notice).toEqual({
      id: "thread:chat#b",
      revision: 200,
      title: "Size the risers",
      body: "B done",
      href: "/chat?thread=chat",
      act: { kind: "reply", threadId: "chat" },
    });
    await tray.mock.calls[0]![0].see();
    expect(unread()).toEqual([]);
    // Republishing the read run neither restores it nor pops it again.
    shell.publish([], true, [], [both]);
    expect(unread()).toEqual([]);
    expect(tray).toHaveBeenCalledTimes(1);
  } finally {
    stops.forEach((stop) => stop());
  }
});

// Review (31aa3915): a memory of 2,000 entries forgot the oldest of a longer list on every update
// and popped them again. The memory is now exactly the current list.
test("a list longer than any fixed memory, read again and again, pops each entry once", () => {
  shell = noticeRegister();
  const shown = vi.fn<(due: Due) => void>();
  const stop = followNotices("tray", shown);
  const rows = Array.from({ length: 2_001 }, (_, i) => ({ ...row, key: `action:${i}` }));
  try {
    shell.publish(rows, true);
    expect(shown).toHaveBeenCalledTimes(2_001);
    for (let i = 0; i < 5; i++) shell.publish([...rows].reverse(), true);
    expect(shown).toHaveBeenCalledTimes(2_001);
    // An entry that leaves the list is forgotten; when it comes back it is new again.
    shell.publish(rows.slice(1), true);
    shell.publish(rows, true);
    expect(ids(shown).filter((id) => id === "action:0")).toHaveLength(2);
  } finally {
    stop();
  }
});

// Review (7f7a2c3b): a surface took the host's empty reading at start as its baseline, so the
// replies the host then restored popped again. The baseline is the first reading after the host
// has read the chat roster.
test("replies restored at start are the baseline and never pop; the next reply does", () => {
  shell = noticeRegister({ chat: 0 });
  const shown = vi.fn<(due: Due) => void>();
  const stop = followNotices("tray", shown);
  try {
    shell.publish([], true);
    shell.publish([], true, [], [chat([run("a", 1, 100)])]);
    expect(unread()).toEqual(["a"]);
    expect(shown).not.toHaveBeenCalled();
    shell.publish([], true, [], [chat([run("a", 1, 100), run("b", 2, 200)])]);
    expect(ids(shown)).toEqual(["thread:chat#b"]);
  } finally {
    stop();
  }
});

// Review (7f7a2c3b): a chat that fell outside the newest unread chats and came back popped again.
test("a chat that leaves the shown chats and returns does not pop again", () => {
  shell = noticeRegister();
  const shown = vi.fn<(due: Due) => void>();
  const stop = followNotices("tray", shown);
  const ids201 = Array.from({ length: 201 }, (_, i) => `c${i}`);
  const roster = (done: (id: string, i: number) => boolean) =>
    ids201.map((id, i) =>
      chatView(id, done(id, i) ? [run("r", 1, i === 0 ? 10_000 : 1_000 + i)] : [run("r", 1)]),
    );
  try {
    shell.publish(
      [],
      true,
      [],
      roster(() => false),
    );
    shell.publish(
      [],
      true,
      [],
      roster((_, i) => i > 0),
    );
    expect(shown).toHaveBeenCalledTimes(200);
    // c0's reply is the newest: c1, the oldest, falls outside the shown chats.
    shell.publish(
      [],
      true,
      [],
      roster(() => true),
    );
    expect(shown).toHaveBeenCalledTimes(201);
    expect(ids(shown).at(-1)).toBe("thread:c0#r");
    void shell.act({ kind: "read-replies", reads: {}, thread: "c0", through: 1 });
    shell.publish(
      [],
      true,
      [],
      roster(() => true),
    );
    expect(unread()).toContain("r");
    expect(shown, "c1 is back in the shown chats and pops nothing").toHaveBeenCalledTimes(201);
  } finally {
    stop();
  }
});
