// @vitest-environment jsdom
// The lane list drawn inline, as a page other than the composer draws it: sections, the marker,
// the caller's row under a title, a section's fix, and the fold.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { LaneId, type Lane, type Lanes } from "@pe/agent-contracts/pea-session";
import { LaneList } from "./lane-list";

afterEach(cleanup);

const models = ["Opus", "Sonnet", "Haiku", "Mythos", "Fable", "Muse"].map((name) => ({
  model: name.toLowerCase(),
  label: `Claude ${name}`,
}));
const firm: Lane = {
  id: LaneId.make("claude-firm"),
  engine: "claude",
  pays: "firm-key",
  via: { kind: "direct" },
  label: "x",
  state: { is: "ready", models: [models[0]!, ...models.slice(1)] },
};
const codex: Lane = {
  id: LaneId.make("codex-sub"),
  engine: "codex",
  pays: "subscription",
  via: { kind: "gateway", name: "Aperture" },
  label: "x",
  state: { is: "needs", why: "not-signed-in" },
};
const lanes: Lanes = { default: { lane: firm.id, model: "sonnet" }, lanes: [codex, firm] };

test("an inline list: sections, marker, the caller's rows, a fix by its act, and the fold", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const onChoose = vi.fn();
  const action = vi.fn((_lane: Lane, act: string | undefined) => <button>{`Fix ${act}`}</button>);
  render(
    <LaneList
      aria-label="Where new chats start"
      reading={{ state: "ready", observation: lanes }}
      startsHere={lanes.default!}
      onChoose={onChoose}
      action={action}
      below={(lane) => (lane.state.is === "ready" ? <span>Remove key</span> : null)}
      fold={4}
    />,
  );
  expect([...document.querySelectorAll(".dl-row-head")].map((h) => h.textContent)).toEqual([
    "Claude · Firm key",
    "Codex · Your subscription through Aperture",
  ]);
  expect(screen.getByText("Remove key")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Fix sign-in" })).toBeTruthy();
  expect(screen.getByRole("option", { name: /^Sonnet/ }).textContent).toContain("new chats");
  // Four rows of the section show (the caller's row and three models), then "N more".
  expect(screen.queryByRole("option", { name: /^Mythos/ })).toBeNull();
  fireEvent.click(screen.getByText(/3 more/));
  fireEvent.click(screen.getByRole("option", { name: /^Mythos/ }));
  expect(onChoose).toHaveBeenCalledWith({ lane: firm.id, model: "mythos" });
});
