import { expect, test, vi } from "vite-plus/test";
import type { RegisterRow } from "@pe/agent-contracts";
import type { ChatReplyView } from "../../../host/src/replies.ts";
import { noticeRegister } from "./notice-register.test-support";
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
const chat = (runs: ChatReplyView["runs"]): ChatReplyView => ({
  threadId: "chat",
  what: "Size the risers",
  url: "/chat?thread=chat",
  runs,
});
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

// Repro (held b75ddff5 and earlier): run A's completion reached the host after run B's, and a mark
// ordered by run hid A. Unread is a set per chat, so both stay unread and both pop.
test("a run whose completion arrives after a later run's is still unread and still pops", () => {
  shell = noticeRegister();
  const shown = vi.fn<(due: Due) => void>();
  const stop = followNotices("tray", shown);
  try {
    shell.publish([], true, [], [chat([{ id: "b", at: 200, says: "B done" }])]);
    shell.publish(
      [],
      true,
      [],
      [
        chat([
          { id: "a", at: 100, says: "A done" },
          { id: "b", at: 200, says: "B done" },
        ]),
      ],
    );
    expect(ids(shown)).toEqual(["thread:chat#b", "thread:chat#a"]);
    expect(unread()).toEqual(["a", "b"]);
  } finally {
    stop();
  }
});

// Repro: two surfaces raced one delivered mark, so whichever lost showed nothing. Now each reads
// the same host list; each may pop once, and reading on one clears it for both.
test("two surfaces see the same unread set, and a card reads only its own run", async () => {
  shell = noticeRegister();
  const tray = vi.fn<(due: Due) => void>();
  const panel = vi.fn<(due: Due) => void>();
  const stops = [followNotices("tray", tray), followNotices("tray", panel)];
  try {
    shell.publish(
      [],
      true,
      [],
      [
        chat([
          { id: "a", at: 100, says: "A done" },
          { id: "b", at: 200, says: "B done" },
        ]),
      ],
    );
    expect(ids(tray)).toEqual(["thread:chat#a", "thread:chat#b"]);
    expect(ids(panel)).toEqual(ids(tray));
    expect(tray.mock.calls[1]![0].notice).toEqual({
      id: "thread:chat#b",
      revision: 200,
      title: "Size the risers",
      body: "B done",
      href: "/chat?thread=chat",
      act: { kind: "reply", threadId: "chat" },
    });
    await tray.mock.calls[1]![0].see();
    expect(unread()).toEqual(["a"]);
    // Republishing the read run neither restores it nor pops it again.
    shell.publish([], true, [], [chat([{ id: "b", at: 200, says: "B done" }])]);
    expect(unread()).toEqual(["a"]);
    expect(tray).toHaveBeenCalledTimes(2);
  } finally {
    stops.forEach((stop) => stop());
  }
});
