// @vitest-environment jsdom
// The lane list drawn inline, as a page other than the composer draws it: sections, the marker,
// the caller's row under a title, a section's fix, and the fold.
import { projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { LaneId, type Lane, type Lanes } from "@pe/agent-contracts/pea-session";
import { LaneList, laneFold, laneHits, laneListParts } from "./lane-list";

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
  state: { is: "ready", models: [models[0]!, ...models.slice(1)] },
};
const codex: Lane = {
  id: LaneId.make("codex-sub"),
  engine: "codex",
  pays: "subscription",
  via: { kind: "gateway", name: projectGatewayOrigin("https://aperture.test") },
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
    "Codex · Your subscription through https://aperture.test",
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

const sentence = (id: string, engine: Lane["engine"], state: Lane["state"]): Lane => ({
  id: LaneId.make(id),
  engine,
  pays: "subscription",
  via: { kind: "direct" },
  state,
});

test("a fix beside a sentence is a real button: its row is not a refused choice", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const press = vi.fn();
  render(
    <LaneList
      aria-label="Models"
      reading={{ state: "ready", observation: { lanes: [codex, firm] } }}
      onChoose={() => {}}
      action={(_lane, act) => <button onClick={press}>{`Fix ${act}`}</button>}
    />,
  );
  const row = screen.getByText("Sign in to use your subscription.").closest(".dl-row")!;
  expect(row.getAttribute("role")).toBeNull();
  expect(row.getAttribute("aria-disabled")).toBeNull();
  expect(row.closest("[aria-disabled=true]")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Fix sign-in" }));
  expect(press).toHaveBeenCalledOnce();
});

test("an engine that is not installed is one section with one fix, whatever its payers", () => {
  const lanes = [
    sentence("codex-sub", "codex", { is: "needs", why: "not-installed" }),
    {
      ...sentence("codex-key", "codex", { is: "needs", why: "key-missing" }),
      pays: "personal-key" as const,
    },
    sentence("codex-gw", "codex", { is: "checking" }),
  ];
  const { hits } = laneHits(lanes);
  expect(hits.map(({ key }) => key)).toEqual(["engine:codex"]);
  const parts = laneListParts({ lanes });
  expect(parts.groupLabelOf(parts.groupOf(hits[0]!)!)).toBe("Codex");
});

test("two gateways on one host are two sections, even when their titles read alike", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const onGateway = (id: string, name: string, model: string): Lane => ({
    id: LaneId.make(id),
    engine: "codex",
    pays: "gateway-key",
    via: { kind: "gateway", name: projectGatewayOrigin(`https://${name}`) },
    state: { is: "ready", models: [{ model, label: model }] },
  });
  const heads = () => [...document.querySelectorAll(".dl-row-head")].map((h) => h.textContent);
  const draw = (lanes: Lane[]) =>
    render(
      <LaneList
        aria-label="Ways to answer"
        reading={{ state: "ready", observation: { lanes } }}
        onChoose={() => {}}
      />,
    );
  draw([
    onGateway("team-a", "gateway.example/team-a", "a-model"),
    onGateway("team-b", "gateway.example/team-b", "b-model"),
  ]);
  expect(heads()).toEqual([
    "Codex · Gateway key through https://gateway.example",
    "Codex · Gateway key through https://gateway.example",
  ]);
  cleanup();
  // Grouping is by setup: two setups that read alike still keep their own models apart.
  draw([
    onGateway("one", "gateway.example", "a-model"),
    onGateway("two", "gateway.example", "b-model"),
  ]);
  expect(heads()).toHaveLength(2);
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["a-model", "b-model"]);
});

test("switched-off sections are drawn only when the caller asks (Settings)", () => {
  const lanes = [firm, sentence("codex-sub", "codex", { is: "off" })];
  expect(laneHits(lanes).hits.some(({ key }) => key === "lane:codex-sub")).toBe(false);
  expect(laneHits(lanes, { off: true }).hits.some(({ key }) => key === "lane:codex-sub")).toBe(
    true,
  );
});

test("the fold never hides the model carrying the new-chats marker", () => {
  const { hits } = laneHits([firm]);
  expect(laneFold(hits, 2, { lane: firm.id, model: "muse" })).toBe(6);
  expect(laneFold(hits, 2, { lane: firm.id, model: "opus" })).toBe(2);
  expect(laneFold(hits, 2, undefined)).toBe(2);
});
