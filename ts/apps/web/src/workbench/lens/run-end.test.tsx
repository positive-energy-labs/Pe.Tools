// @vitest-environment jsdom
// Reviews (31aa3915, 7f7a2c3b): the transcript's end mark named a run from run metadata, then from
// any drawn item, so a prompt or output still arriving could read a reply nobody had seen whole. It
// names only a completed run whose final reply was drawn.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { ItemRef, LaneId, SessionRef, type SessionView } from "@pe/agent-contracts/pea-session";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { sessionMessages } from "../transcript";
import { CurrentThreadViewOwner } from "../thread-view";
import { Lens } from "./view";

vi.mock("#/navigation/notice-feed", () => ({ useAcknowledgeShown: () => () => {} }));
const olderPage = vi.hoisted(() => ({ items: [] as unknown[], olderItems: 0 }));
vi.mock("../session-ports", () => ({ loadSessionItems: async () => olderPage }));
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
const view = (
  items: SessionView["items"],
  bPhase: SessionView["runs"][number]["phase"] = "completed",
): SessionView => ({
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
    { ref: turn("run-b"), ordinal: 2, phase: bPhase },
  ],
  items,
  children: [],
  background: [],
  queued: [],
  delivery: { busy: false },
});
const said = (run: string, text: string, streaming = false) =>
  ({
    kind: "assistant",
    ref: ItemRef.make(`${run}-reply`),
    run: turn(run),
    text,
    streaming,
  }) as const;
const asked = (run: string) =>
  ({
    kind: "user",
    ref: ItemRef.make(`${run}-prompt`),
    run: turn(run),
    text: "Size the risers.",
    attachments: [],
    context: {},
  }) as const;
const markOf = (container: HTMLElement) => {
  const mark = container.querySelector<HTMLElement>("[data-run-end], [aria-hidden].h-px");
  return mark?.dataset.runEnd ? `${mark.dataset.runEnd}#${mark.dataset.runOrdinal}` : undefined;
};
const draw = (session: SessionView) =>
  render(
    <CurrentThreadViewOwner threadKey={ref} registry={AtomRegistry.make()}>
      <Lens session={session} messages={sessionMessages(session)} />
    </CurrentThreadViewOwner>,
  ).container;
const endMark = (session: SessionView) => markOf(draw(session));

test("the end mark names the completed run whose final reply was drawn last, and nothing else", () => {
  expect(endMark(view([said("run-a", "First answer.")]))).toBe("run-a#1");
  cleanup();
  expect(endMark(view([said("run-a", "First answer."), said("run-b", "Second.")]))).toBe("run-b#2");
  cleanup();
  expect(endMark(view([]))).toBeUndefined();
});

test("a prompt alone, or output still arriving, never moves the end mark", () => {
  expect(endMark(view([said("run-a", "First answer."), asked("run-b")], "running"))).toBe(
    "run-a#1",
  );
  cleanup();
  expect(
    endMark(view([said("run-a", "First answer."), said("run-b", "Half of it", true)], "running")),
  ).toBe("run-a#1");
  cleanup();
  expect(endMark(view([asked("run-a")]))).toBeUndefined();
});

// Review (e0d6351e): the end mark looked only at the live items, so a reply drawn from an older
// page never got one and its chat was never read.
test("a reply drawn from an older page carries the end mark", async () => {
  olderPage.items = [said("run-a", "First answer.")];
  const container = draw({ ...view([asked("run-b")], "running"), olderItems: 1 });
  expect(markOf(container)).toBeUndefined();
  fireEvent.click(screen.getByRole("button", { name: "Load older messages" }));
  await waitFor(() => expect(markOf(container)).toBe("run-a#1"));
});
