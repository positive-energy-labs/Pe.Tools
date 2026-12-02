// @vitest-environment jsdom
// The composer's picker alone over sample readings: one list of models, a section per engine and
// payer, sections that cannot answer after the ready ones (owner verdict 3b, 2026-11-30).
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { LaneChoice, Lanes } from "@pe/agent-contracts/pea-session";
import { PICKER_MACHINES } from "#/design-system/lanes-picker";
import { laneHits } from "#/host/lane-list";
import { composerModels, ProviderControl } from "./composer-provider";

afterEach(cleanup);

test("the cold provider snapshot reads as waiting", () => {
  const { lanes } = PICKER_MACHINES.owner.lanes;
  expect(
    composerModels(
      {
        state: "ready",
        observation: { lanes: lanes.map((lane) => ({ ...lane, state: { is: "checking" } })) },
      },
      undefined,
      true,
    ).status,
  ).toBe("pending");
});

function open(lanes: Lanes, { chat, draft }: { chat?: LaneChoice; draft?: LaneChoice } = {}) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const onPick = vi.fn();
  const started = chat && lanes.lanes.find(({ id }) => id === chat.lane)!;
  const catalog = composerModels(
    { state: "ready", observation: lanes },
    started && chat
      ? (({ state: _state, ...identity }) => ({ ...chat, lane: { kind: "live", ...identity } }))(
          started,
        )
      : undefined,
    !chat,
    draft,
  );
  render(
    <ProviderControl
      catalog={catalog}
      isNew={!chat}
      disabled={false}
      open
      onOpenChange={() => {}}
      rung={undefined}
      onPick={onPick}
    />,
  );
  const list = screen.getByRole("listbox");
  const heads = () =>
    [...document.querySelectorAll(".dl-row-head")].map((head) => head.textContent?.trim());
  const options = () =>
    within(list)
      .queryAllByRole("option")
      .map((row) => row.textContent);
  return { onPick, heads, options };
}

const { coworker, owner, credit, crowded, nothing } = PICKER_MACHINES;

test("one ready section reads as a plain list of models under one title", () => {
  const { heads, options } = open({
    ...coworker.lanes,
    lanes: coworker.lanes.lanes.slice(0, 1),
  });
  expect(heads()).toEqual(["Claude · Firm key"]);
  expect(options()).toEqual(["Opus 5.5", "Sonnet 5.5new chats", "Haiku 5.5"]);
});

test("several ready sections group by engine and payer, the one that cannot answer last", () => {
  const { heads } = open(owner.lanes);
  expect(heads()).toEqual([
    "Codex · Your subscription",
    "Claude · Your subscription",
    "Codex · Your key",
    "Codex · Your subscription through https://aperture",
    "Claude · Gateway key through https://aperture",
    "Claude · Your key",
  ]);
});

test("in a draft one press on a model chooses its engine, payer and model", () => {
  const { onPick } = open(owner.lanes);
  fireEvent.click(screen.getAllByRole("option", { name: /^Opus 5\.5/ })[1]!);
  expect(onPick).toHaveBeenCalledWith({ lane: "claude-gw", model: "opus" });
});

test("a started chat lists only its own section's models, with no new-chat marker", () => {
  const { heads, options } = open(owner.lanes, { chat: owner.chat });
  expect(heads()).toEqual(["Claude · Gateway key through https://aperture"]);
  expect(options()).toEqual(["Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]);
});

test("a section the firm must fix says why, offers no button, and cannot be chosen", () => {
  const { heads, onPick } = open(credit.lanes);
  expect(heads()).toEqual(["Codex · Your subscription", "Claude · Firm key"]);
  const row = screen
    .getByText("Your firm must top up its API key.")
    .closest<HTMLElement>(".dl-row")!;
  // A sentence with its fix, not a refused choice: a refused row would disable the fix inside it.
  expect(row.getAttribute("role")).toBeNull();
  expect(row.getAttribute("aria-disabled")).toBeNull();
  expect(within(row).queryByRole("button")).toBeNull();
  fireEvent.click(row);
  expect(onPick).not.toHaveBeenCalled();
});

test("a started chat whose section cannot answer shows only that section and its fix", () => {
  const { heads, options } = open(credit.lanes, { chat: credit.chat });
  expect(heads()).toEqual(["Claude · Firm key"]);
  // The sentence is a note beside the section's title, not a model to choose.
  expect(options()).toEqual([]);
  expect(screen.getByText("Your firm must top up its API key.")).toBeTruthy();
});

test("a crowded machine shows three that cannot answer after the ready one and counts the rest", () => {
  const { heads } = open(crowded.lanes);
  expect(heads()).toHaveLength(4);
  expect(heads()[0]).toBe("Claude · Firm key");
  // Ten set up: one ready, eight that need something, one switched off and left out.
  expect(laneHits(crowded.lanes.lanes).hidden).toBe(5);
  expect(screen.getByText("5 more not ready")).toBeTruthy();
  // With nothing ready, every section that cannot answer is the list; Codex, not installed, is
  // one section for both its payers.
  expect(laneHits(nothing.lanes.lanes).hits.map(({ key }) => key)).toEqual([
    "lane:claude-sub",
    "engine:codex",
    "lane:claude-firm",
  ]);
});

test("search finds models by their name and by their section's name", () => {
  open(owner.lanes);
  const search = screen.getByRole("combobox");
  fireEvent.change(search, { target: { value: "aperture" } });
  const heads = [...document.querySelectorAll(".dl-row-head")].map((head) => head.textContent);
  expect(heads).toEqual([
    "Codex · Your subscription through https://aperture",
    "Claude · Gateway key through https://aperture",
  ]);
  fireEvent.change(search, { target: { value: "haiku" } });
  expect(screen.getAllByRole("option").map((row) => row.textContent)).toEqual([
    "Haiku 5.5",
    "Haiku 5.5",
  ]);
});

test("a stale trait choice is dropped as the lanes reading resolves it", () => {
  const catalog = composerModels({ state: "ready", observation: coworker.lanes }, undefined, true, {
    ...coworker.chat,
    options: [
      { id: "gone", value: "x" },
      { id: "effort", value: "high" },
    ],
  });
  expect(catalog.current).toEqual({ ...coworker.chat, options: [{ id: "effort", value: "high" }] });
});
