// @vitest-environment jsdom
import { LaneId } from "@pe/agent-contracts/pea-session";
import type { Reading, RegisterRow } from "@pe/agent-contracts";
import type { SessionView } from "@pe/agent-contracts/pea-session";
import type { NativeMessageEvent } from "@pe/host-contracts/native-adapter";
import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

import { MACHINE_SEEDS } from "./open-examples";

import { NoticeCard } from "./notice";
import { chatView, noticeRegister, run } from "./notice-register.test-support";

const { send, cancel, publishReply } = vi.hoisted(() => ({
  send: vi.fn(),
  cancel: vi.fn(),
  publishReply: vi.fn<(registry: AtomRegistry.AtomRegistry, running: boolean) => void>(),
}));
vi.mock("#/workbench/session-ports", () => ({ sessionPorts: { agent: { send, cancel } } }));
vi.mock(import("#/workbench/session-reading"), async (original) => {
  const { make } = await import("effect/reactivity/Atom");
  const { SessionRef } = await import("@pe/agent-contracts/pea-session");
  const ref = SessionRef.make("t1");
  const observation: SessionView = {
    ref,
    title: "Fixture session",
    environment: "fixture-env",
    lineage: { root: ref },
    model: {
      lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" },
      model: "fixture",
    },
    runs: [],
    items: [],
    children: [],
    background: [],
    queued: [],
    delivery: { busy: false },
  };
  const reading = make<Reading<SessionView>>({ state: "ready", observation });
  publishReply.mockImplementation((registry, running) => {
    const run = { thread: ref, turn: "reply-turn" };
    registry.set(reading, {
      state: "ready",
      observation: {
        ...observation,
        delivery: running ? { busy: true, run, attempt: "reply-attempt" } : { busy: false },
        runs: [{ ref: run, ordinal: 1, phase: running ? "running" : "interrupted" }],
      },
    });
  });
  return { ...(await original()), sessionAtom: () => reading };
});

let register: ReturnType<typeof noticeRegister>;
vi.mock("#/host/resource-stream", () => ({
  peReadings: { subscribe: () => () => {} },
  followBeat: () => () => {},
  shellReadings: () => ({ read: register.read, subscribe: register.subscribe }),
}));
vi.mock("#/host/pe-client", () => ({
  peClient: {
    call: async (key: string, { body }: { body: Parameters<typeof register.act>[0] }) =>
      key === "places.put" ? register.act(body) : { ok: true },
  },
}));

const base = {
  group: "waits",
  revision: 1,
  where: "Assistant",
  at: null,
  url: "/pea?thread=t1",
  author: null,
  basis: null,
  target: null,
  threadId: "t1",
  delivery: "terminal",
} as const;
const revit: RegisterRow = {
  ...base,
  act: null,
  key: "action:a3",
  threadId: null,
  group: "failed",
  verb: "failed",
  what: "revit.start",
  where: "Pea",
  says: "Revit never answered",
  url: null,
};

let postMessage: ReturnType<typeof vi.fn<(message: string) => void>>;
let listeners: Set<(event: NativeMessageEvent) => void>;
const show = (...rows: RegisterRow[]) =>
  act(async () => {
    register.publish(rows, true);
  });
/** Chat t1's completed runs, all ending at the same moment, as the host sees them now. */
const replies = (...runs: string[]) =>
  act(async () => {
    register.publish(
      [],
      true,
      [],
      [
        chatView(
          "t1",
          runs.map((id, i) => run(id, i + 1, 100, "Resized **41 of 43** pipes.")),
          "pipes",
        ),
      ],
    );
  });
const unread = () =>
  (register.read().Runs.outcome as { value: { replies: { run: string }[] } }).value.replies.map(
    ({ run }) => run,
  );
const card = () => screen.queryByRole("status", { name: "notice" });
beforeEach(() => {
  sessionStorage.clear();
  register = noticeRegister();
  // The host meets chat t1 before any of its runs completes.
  register.publish([], true, [], [chatView("t1", [], "pipes")]);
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
      postMessage(message: unknown) {
        if (typeof message === "string") postMessage(message);
      },
      addEventListener: (_event, receive) => void listeners.add(receive),
      removeEventListener: (_event, receive) => void listeners.delete(receive),
    },
  };
  for (const door of [send, cancel]) door.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.chrome;
});

test("a fixture cannot follow a live Register notice", async () => {
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture />);
  expect(listeners.size).toBe(1);
  await replies("u1");
  expect(card()).toBeNull();
  expect(postMessage).not.toHaveBeenCalled();
});

test("the tray sizes the native card, dismisses without seeing, and ignores delivery replay", async () => {
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture={false} />);
  await show(revit);
  expect(await screen.findByText("1/1")).toBeTruthy();
  expect(postMessage).toHaveBeenCalledWith(expect.stringContaining('"type":"notice-card"'));
  fireEvent.click(screen.getByRole("button", { name: "dismiss" }));
  expect(card()).toBeNull();
  expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: "notice-hide" }));
  // The same reading again (a replay, or any unrelated update) puts up nothing new.
  await show(revit);
  await show(revit);
  expect(card()).toBeNull();
  expect(register.read().Runs.outcome).toMatchObject({
    value: { seen: {} },
  });
  await show({ ...revit, revision: revit.revision + 1 });
  expect(await screen.findByText("1/1")).toBeTruthy();
  act(() => listeners.forEach((listener) => listener({ data: { type: "notice", notice: null } })));
  expect(card()).toBeNull();
});

// Verifier repro (b75ddff5): the tray matched cards by chat and end time, so a chat's second run
// ending at the same moment replaced the first. Each run is its own card, and dismissing the shown
// card reads that run alone.
// Cards are keyed by chat and run number, so a later reply ending at the same moment still gets
// its own card, and dismissing it reads the chat through that reply.
test("a later reply of one chat with the same end time puts up its own card", async () => {
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture={false} />);
  await replies("u1");
  expect(await screen.findByText("1/1")).toBeTruthy();
  await replies("u1", "u2");
  expect(await screen.findByText("1/2")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "next" }));
  expect(await screen.findByText("2/2")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "dismiss" }));
  await waitFor(() => expect(unread()).toEqual([]));
  expect(card()).toBeNull();
});

test("the card sends and stops a reply through its typed thread action", async () => {
  const run = { thread: "t1", turn: "reply-turn" };
  const registry = AtomRegistry.make();
  send.mockResolvedValue({ ok: true, value: { run } });
  cancel.mockImplementation(async () => {
    publishReply(registry, false);
    return { ok: true };
  });
  render(
    <RegistryContext.Provider value={registry}>
      <NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture={false} />
    </RegistryContext.Provider>,
  );
  await replies("u1");
  fireEvent.change(await screen.findByRole("textbox", { name: "reply to Pea" }), {
    target: { value: "Please review the remaining pipe." },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(send).toHaveBeenCalledExactlyOnceWith({
    session: "t1",
    delivery: { kind: "send" },
    draftRevision: expect.any(String),
    text: "Please review the remaining pipe.",
    attachments: [],
    context: {},
  });
  act(() => publishReply(registry, true));
  fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
  await waitFor(() =>
    expect(cancel).toHaveBeenCalledExactlyOnceWith({
      session: "t1",
      target: { run, attempt: "reply-attempt" },
    }),
  );
  expect(await screen.findByRole("button", { name: "Send" })).toBeTruthy();
});

test("the card retries a lost send response with the same draft revision", async () => {
  send.mockRejectedValueOnce(Error("Response lost")).mockResolvedValue({
    ok: true,
    value: { session: "t1" },
  });
  render(<NoticeCard reading={MACHINE_SEEDS["no-revit"]} fixture={false} />);
  await replies("u1");
  fireEvent.change(await screen.findByRole("textbox", { name: "reply to Pea" }), {
    target: { value: "Please keep this reply." },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await screen.findByText("Response lost", { exact: false });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]?.[0].draftRevision).toBe(send.mock.calls[0]?.[0].draftRevision);
});
