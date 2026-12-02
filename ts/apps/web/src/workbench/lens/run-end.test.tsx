// @vitest-environment jsdom
// Review (31aa3915): the transcript's end mark named the run from run metadata, so a snapshot
// carrying a finished run with none of its items drawn yet would read that run unseen.
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { ItemRef, LaneId, SessionRef, type SessionView } from "@pe/agent-contracts/pea-session";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { sessionMessages } from "../transcript";
import { CurrentThreadViewOwner } from "../thread-view";
import { Lens } from "./view";

vi.mock("#/navigation/notice-feed", () => ({ useAcknowledgeShown: () => () => {} }));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
afterEach(cleanup);

const ref = SessionRef.make("t");
const turn = (id: string) => ({ thread: ref, turn: id });
const view = (items: SessionView["items"]): SessionView => ({
  ref,
  title: "Chat",
  environment: "fixture-env",
  lineage: { root: ref },
  model: {
    lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" },
    model: "fixture",
  },
  runs: [
    { ref: turn("run-a"), ordinal: 1, phase: "completed" },
    { ref: turn("run-b"), ordinal: 2, phase: "completed" },
  ],
  items,
  children: [],
  background: [],
  queued: [],
  delivery: { busy: false },
});
const said = (run: string, text: string) =>
  ({
    kind: "assistant",
    ref: ItemRef.make(`${run}-reply`),
    run: turn(run),
    text,
    streaming: false,
  }) as const;
const endMark = (session: SessionView) => {
  const { container } = render(
    <CurrentThreadViewOwner threadKey={ref} registry={AtomRegistry.make()}>
      <Lens session={session} messages={sessionMessages(session)} />
    </CurrentThreadViewOwner>,
  );
  return container.querySelector("[data-run-end]")?.getAttribute("data-run-end");
};

test("the end mark names the run whose items were drawn last, never a run with none drawn", () => {
  expect(endMark(view([said("run-a", "First answer.")]))).toBe("run-a");
  cleanup();
  expect(endMark(view([said("run-a", "First answer."), said("run-b", "Second.")]))).toBe("run-b");
  cleanup();
  expect(endMark(view([]))).toBeUndefined();
});
