// @vitest-environment jsdom
import { EngineSentence } from "@pe/agent-contracts/pea-session";
// The composer drawn alone over the real draft controller: a seeded draft, a session that may be
// running, and a catalog. Each test is one review finding (2026-11-29) held shut.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { DateTime } from "effect";
import { readingKey } from "@pe/agent-contracts";
import {
  AssetRef,
  SessionRef,
  LaneId,
  type Lane,
  type LaneChoice,
  type Lanes,
  type Model,
  type ComposerCommands,
  type MessageDraft,
  type SessionView,
  type SessionLane,
} from "@pe/agent-contracts/pea-session";
import { peReadings } from "../host/resource-stream";
import { createComposer } from "#/workbench/composer-controller";
import { useComposer } from "#/workbench/use-composer";
import { CHAT_SEEDS } from "../design-system/chat-examples";
import { assetCount, CaptureStrip, type ThreadAsset } from "./capture-strip";
import { ComposerDrawing } from "./composer";

const door = vi.hoisted(() => vi.fn());
vi.mock("#/host/pe-client", () => ({ peClient: { call: door } }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  door.mockReset();
});

const ref = SessionRef.make("thread");
const key = { session: ref };
const run = { thread: ref, turn: "running" };
const doc = {
  key: "doc:s/1",
  kind: "document" as const,
  title: "Model A",
  facts: {},
  takenAt: "2026-11-29T00:00:00Z",
};
const instance = { lane: LaneId.make("instance-one"), model: "first-model" };
const firstModel = { model: instance.model, label: "First model" };
const firstLane = (models: readonly [Model, ...Model[]]): Lane => ({
  id: instance.lane,
  engine: "codex",
  pays: "subscription",
  via: { kind: "direct" },
  label: "Codex, direct",
  state: { is: "ready", models },
});
const CATALOG: Lanes = { default: instance, lanes: [firstLane([firstModel])] };

function mount({
  draft = { text: "", attachments: [], context: {} },
  busy = false,
  catalog = CATALOG,
  engine = [],
  providers = [],
  isNew = false,
  localKeys = ["new"],
  model = instance,
  startedOn,
  onNewChat,
}: {
  draft?: MessageDraft;
  busy?: boolean;
  catalog?: Lanes;
  engine?: ComposerCommands;
  providers?: unknown[];
  isNew?: boolean;
  localKeys?: string[];
  model?: LaneChoice;
  startedOn?: SessionLane;
  onNewChat?: () => void;
} = {}) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const catalogs = new Set<
    (frame: Parameters<Parameters<typeof peReadings.subscribe>[1]>[0]) => void
  >();
  vi.spyOn(peReadings, "subscribe").mockImplementation((request, accept) => {
    const at = readingKey(request);
    if (request.kind === "agent-lanes") {
      accept({ key: at, kind: "snapshot", value: catalog });
      catalogs.add(accept);
    }
    if (request.kind === "agent-composer-commands")
      accept({ key: at, kind: "snapshot", value: engine });
    return () => {};
  });
  door.mockImplementation(async (id: string) => {
    if (id === "agent-settings.get") return { providers };
    throw Error(`Unexpected door ${id}`);
  });
  const { state: _status, ...identity } = firstLane([firstModel]);
  const session: SessionView = {
    ref,
    title: "Thread",
    lineage: { root: ref },
    model: { ...model, lane: startedOn ?? { kind: "live", ...identity, id: model.lane } },
    runs: busy ? [{ ref: run, phase: "running", startedAt: DateTime.makeUnsafe(0) }] : [],
    delivery: busy ? { busy: true, run } : { busy: false },
    items: [],
    children: [],
    background: [],
  };
  const agent = {
    send: vi.fn().mockResolvedValue({ ok: true, value: { session: ref } }),
    setModel: vi.fn().mockResolvedValue({ ok: true, value: instance }),
    cancel: vi.fn().mockResolvedValue({ ok: true, value: { stopped: [run] } }),
  };
  const stored = JSON.stringify({ normal: { ...draft, revision: "seed" } });
  const controller = createComposer({
    readSession: () => (isNew ? undefined : session),
    agent,
    assets: { stage: async () => ({ ok: true, value: AssetRef.make("staged") }) },
    storage: { getItem: () => stored, setItem() {} },
    onCreated() {},
  });
  const handle = { value: { state: "ready" as const, value: CHAT_SEEDS.attach.readings } };
  function Box({ local }: { local: string }) {
    return (
      <ComposerDrawing
        composer={useComposer(controller, isNew ? { local } : key)}
        handle={handle}
        {...(isNew ? {} : { session })}
        messages={[]}
        remote
        draft={isNew}
        openSession={() => {}}
        {...(onNewChat ? { onNewChat } : {})}
      />
    );
  }
  const registry = AtomRegistry.make();
  render(
    <RegistryContext.Provider value={registry}>
      {localKeys.map((local) => (
        <Box key={local} local={local} />
      ))}
    </RegistryContext.Provider>,
  );
  const messages = screen.getAllByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  const message = messages[0]!;
  const staleCatalog = () => {
    const at = readingKey({ kind: "agent-lanes" });
    act(() => catalogs.forEach((accept) => accept({ kind: "stale", key: at })));
  };
  const publishDefault = (defaultModel: Lanes["default"]) =>
    act(() =>
      catalogs.forEach((accept) =>
        accept({
          kind: "snapshot",
          key: readingKey({ kind: "agent-lanes" }),
          value: { ...catalog, ...(defaultModel ? { default: defaultModel } : {}) },
        }),
      ),
    );
  return {
    agent,
    message,
    messages,
    publishDefault,
    staleCatalog,
    editor: () => controller.view(isNew ? { local: localKeys[0]! } : key).editor,
  };
}

test("two open unsent drafts show and send the same newly saved default", async () => {
  const saved = { ...instance, model: "second-model" };
  const { agent, messages, publishDefault } = mount({
    isNew: true,
    localKeys: ["one", "two"],
    catalog: {
      ...CATALOG,
      lanes: [firstLane([firstModel, { model: saved.model, label: "Second model" }])],
    },
  });
  expect(await screen.findAllByRole("button", { name: /current First model/ })).toHaveLength(2);
  publishDefault(saved);
  expect(await screen.findAllByRole("button", { name: /current Second model/ })).toHaveLength(2);
  for (const [i, message] of messages.entries()) {
    fireEvent.change(message, { target: { value: `Draft ${i}` } });
    fireEvent.keyDown(message, { key: "Enter" });
  }
  await waitFor(() => expect(agent.send).toHaveBeenCalledTimes(2));
  expect(agent.send).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ text: "Draft 0", model: saved }),
  );
  expect(agent.send).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ text: "Draft 1", model: saved }),
  );
  for (const [input] of agent.send.mock.calls) expect(input).not.toHaveProperty("session");
});

test("a draft saves its exact route and model as the new chat default", async () => {
  const firm = {
    ...firstLane([{ model: "firm-model", label: "Firm model" }]),
    id: LaneId.make("codex-firm"),
    pays: "firm-key" as const,
    label: "Codex firm key",
  };
  const { agent, messages, publishDefault } = mount({
    isNew: true,
    localKeys: ["one", "two"],
    catalog: { ...CATALOG, lanes: [firstLane([firstModel]), firm] },
  });
  const pickers = await screen.findAllByRole("button", { name: /^Choose a model/ });
  fireEvent.click(pickers[0]!);
  fireEvent.click(await screen.findByRole("option", { name: "Codex firm key" }));
  fireEvent.click(await screen.findByRole("option", { name: "Firm model" }));
  const choice = { lane: firm.id, model: "firm-model" };
  await waitFor(() => expect(agent.setModel).toHaveBeenCalledWith(choice));
  publishDefault(choice);
  expect(await screen.findAllByRole("button", { name: /current Firm model/ })).toHaveLength(2);
  publishDefault(instance);
  expect(await screen.findAllByRole("button", { name: /current Firm model/ })).toHaveLength(1);
  for (const [i, message] of messages.entries()) {
    fireEvent.change(message, { target: { value: `Draft ${i}` } });
    fireEvent.keyDown(message, { key: "Enter" });
  }
  await waitFor(() => expect(agent.send).toHaveBeenCalledTimes(2));
  expect(agent.send).toHaveBeenNthCalledWith(1, expect.objectContaining({ model: choice }));
  expect(agent.send).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: instance }));
});

test("a status prefill never costs the draft: only composer commands are offered over it", async () => {
  const draft = {
    text: "Check @Model A",
    attachments: [AssetRef.make("plan.pdf")],
    context: { mentions: [doc] },
  };
  const { message, editor } = mount({ draft, engine: [{ kind: "command", name: "compact" }] });
  expect(message.value).toBe("Check @Model A");
  fireEvent.click(screen.getByRole("button", { name: /^Context window: .*, type \/context$/ }));
  await waitFor(() => expect(message.value).toBe("/context"));
  // The prefill is edited into an engine command's word: the engine's rows are not offered here.
  fireEvent.change(message, { target: { value: "/co" } });
  expect(await screen.findByRole("option", { name: /^\/context/ })).toBeTruthy();
  expect(screen.queryByRole("option", { name: /\/compact/ })).toBeNull();
  fireEvent.keyDown(message, { key: "Escape" });
  fireEvent.keyDown(message, { key: "Escape" });
  await waitFor(() => expect(message.value).toBe("Check @Model A"));
  expect(screen.getByRole("button", { name: "Remove @Model A" })).toBeTruthy();
  expect(screen.getByText("Attachment 1")).toBeTruthy();
  expect(editor()).toMatchObject(draft);
});

test("picker offers models only from the ready lane", async () => {
  const blocked: Lane = {
    id: LaneId.make("claude"),
    engine: "claude",
    pays: "firm-key",
    via: { kind: "direct" },
    label: "Claude · Firm key",
    state: {
      is: "needs",
      what: EngineSentence.make("Credit balance is too low"),
      act: "check-again",
    },
  };
  const { agent, editor } = mount({
    isNew: true,
    catalog: { lanes: [blocked, firstLane([firstModel])] },
  });
  fireEvent.click(await screen.findByRole("button", { name: /^Choose a model/ }));
  const unavailable = screen.getByRole("option", { name: new RegExp(blocked.label) });
  expect(unavailable.getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByText("Credit balance is too low")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
  fireEvent.click(unavailable);
  expect(agent.setModel).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("option", { name: "Codex, direct" }));
  fireEvent.click(await screen.findByRole("option", { name: "First model" }));
  await waitFor(() => expect(editor().model).toEqual(instance));
  expect(agent.setModel).toHaveBeenCalledWith(instance);
});

test("modified Enter sends what is typed; a command given words it takes none of says so", async () => {
  const { agent, message } = mount();
  fireEvent.change(message, { target: { value: "/stop now" } });
  fireEvent.keyDown(message, { key: "Enter" });
  expect(await screen.findByText(/\/stop takes nothing after it/)).toBeTruthy();
  expect(agent.cancel).not.toHaveBeenCalled();
  expect(message.value).toBe("/stop now");
  fireEvent.keyDown(message, { key: "Enter", ctrlKey: true });
  await waitFor(() =>
    expect(agent.send).toHaveBeenCalledWith(expect.objectContaining({ text: "/stop now" })),
  );
  // The reason was about the text just sent; it leaves with it.
  expect(screen.queryByText(/\/stop takes nothing after it/)).toBeNull();
  // With the menu open on a shadowed word, Ctrl+Enter still sends it: the engine's own /context.
  fireEvent.change(message, { target: { value: "/context" } });
  await screen.findByRole("option", { name: /^\/context/ });
  fireEvent.keyDown(message, { key: "Enter", ctrlKey: true });
  await waitFor(() =>
    expect(agent.send).toHaveBeenLastCalledWith(expect.objectContaining({ text: "/context" })),
  );
});

test("Send includes the viewer URL even without mentions", async () => {
  const original = window.location.href;
  window.history.replaceState(null, "", "/ops?target=viewer-model");
  try {
    const { agent, message } = mount();
    fireEvent.change(message, { target: { value: "Check this model" } });
    fireEvent.keyDown(message, { key: "Enter", ctrlKey: true });
    await waitFor(() =>
      expect(agent.send).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "Check this model",
          context: expect.objectContaining({
            viewer: { path: "/ops", documentKey: "viewer-model" },
          }),
        }),
      ),
    );
  } finally {
    window.history.replaceState(null, "", original);
  }
});

test("a running turn's Stop stops it under a status word's prefill", async () => {
  const { agent, message } = mount({ busy: true });
  fireEvent.click(screen.getByRole("button", { name: /^Context window: .*, type \/context$/ }));
  await waitFor(() => expect(message.value).toBe("/context"));
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await waitFor(() => expect(agent.cancel).toHaveBeenCalled());
});

test("a trait is picked on a ready catalog only, drops options the model no longer offers, and returns to defaults", async () => {
  const effort = {
    kind: "select" as const,
    id: "effort",
    label: "Effort",
    defaultValue: "low",
    choices: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ],
  };
  const { agent, message, staleCatalog } = mount({
    catalog: {
      default: instance,
      lanes: [firstLane([{ ...firstModel, traits: [effort] }])],
    },
    model: {
      ...instance,
      options: [
        { id: "effort", value: "high" },
        { id: "retired", value: "x" },
      ],
    },
  });
  fireEvent.change(message, { target: { value: "/reasoning" } });
  fireEvent.click(await screen.findByRole("option", { name: /^\/reasoning/ }));
  fireEvent.click(await screen.findByRole("option", { name: "Low" }));
  await waitFor(() =>
    expect(agent.setModel).toHaveBeenLastCalledWith({
      session: ref,
      model: instance.model,
      options: [{ id: "effort", value: "low" }],
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Use the model's defaults" }));
  await waitFor(() =>
    expect(agent.setModel).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ options: expect.anything() }),
    ),
  );
  const calls = agent.setModel.mock.calls.length;
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  staleCatalog();
  fireEvent.change(message, { target: { value: "/reasoning" } });
  fireEvent.click(await screen.findByRole("option", { name: /^\/reasoning/ }));
  const low = await screen.findByRole("option", { name: "Low" });
  await waitFor(() => expect(low.getAttribute("aria-disabled")).toBe("true"));
  fireEvent.click(low);
  expect(agent.setModel.mock.calls.length).toBe(calls);
});

test("/model sonnet opens the model rung searching sonnet; a row is offered as its control is", async () => {
  const { message } = mount({
    catalog: {
      default: instance,
      lanes: [firstLane([firstModel, { model: "sonnet", label: "Sonnet" }])],
    },
  });
  fireEvent.change(message, { target: { value: "/model sonnet" } });
  fireEvent.keyDown(message, { key: "Enter" });
  const search = (await screen.findByRole("combobox", { name: /./ })) as HTMLInputElement;
  await waitFor(() => expect(search.value).toBe("sonnet"));
  expect(screen.getByRole("option", { name: /Sonnet/ })).toBeTruthy();
  expect(screen.queryByRole("option", { name: /First model/ })).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  // The chosen model has no reasoning choice: its row says so rather than opening nothing.
  fireEvent.change(message, { target: { value: "/rea" } });
  const reasoning = await screen.findByRole("option", { name: /^\/reasoning/ });
  expect(reasoning.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(reasoning);
  expect(message.value).toBe("/rea");
});

test("/engine in an existing thread opens its Model level without an engine filter", async () => {
  const { message } = mount();
  fireEvent.change(message, { target: { value: "/engine other" } });
  fireEvent.keyDown(message, { key: "Enter" });
  expect(await screen.findByRole("option", { name: "First model", selected: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open Pea settings" })).toBeTruthy();
});

test("the strip's list filters by kind, and a model mention's source turn is its own action", async () => {
  const assets: ThreadAsset[] = [
    { messageId: "m1", turn: 1, kind: "model", name: "Model A", mention: doc },
    {
      messageId: "m1",
      turn: 1,
      kind: "file",
      name: "plan.pdf",
      mimeType: "application/pdf",
      size: 9,
    },
    { messageId: "m2", turn: 2, kind: "capture", name: "Level 1", src: "data:image/png;base64," },
  ];
  expect(assetCount(assets)).toBe("1 capture 1 file 1 model");
  // jsdom has no CSS.escape, which finds the source message.
  if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
  const moment = document.createElement("div");
  moment.dataset.annotation = "moment";
  moment.dataset.key = "m1";
  // Chromium's scrollIntoView returns a promise of a result; a press must not take it as its outcome.
  const scroll = vi.fn(() => Promise.resolve({}));
  moment.scrollIntoView = scroll;
  document.body.append(moment);
  const onMention = vi.fn();
  function Strip() {
    const [open, setOpen] = useState(true);
    return (
      <CaptureStrip assets={assets} onMention={onMention} open={open} onOpenChange={setOpen} />
    );
  }
  render(<Strip />);
  const names = () => screen.getAllByRole("option").map((option) => option.textContent);
  fireEvent.click(await screen.findByRole("button", { name: "1 captures" }));
  await waitFor(() => expect(names()).toEqual([expect.stringContaining("Level 1")]));
  fireEvent.click(screen.getByRole("button", { name: "1 model" }));
  await waitFor(() => expect(names()).toEqual([expect.stringContaining("Model A")]));
  fireEvent.click(screen.getByRole("button", { name: "Go to turn 1" }));
  expect(scroll).toHaveBeenCalled();
  expect(onMention).not.toHaveBeenCalled();
  await act(() => Promise.resolve());
  expect(screen.getByRole("button", { name: "Go to turn 1" })).toBeTruthy();
  moment.remove();
});

test.each([
  ["checking", "Pea is still checking Codex. Try again in a moment."],
  ["off", "Codex is switched off. Turn it on in Settings."],
] as const)("a started chat shows the %s status and keeps its text", async (is, messageText) => {
  const { message, agent } = mount({
    draft: { text: "Keep this text", attachments: [], context: {} },
    catalog: { lanes: [{ ...firstLane([firstModel]), state: { is } }] },
  });
  expect(await screen.findByText(messageText)).toBeTruthy();
  if (is === "off") expect(screen.getByRole("button", { name: "Open Settings" })).toBeTruthy();
  fireEvent.keyDown(message, { key: "Enter" });
  expect(agent.send).not.toHaveBeenCalled();
  expect(message.value).toBe("Keep this text");
});

test("a retired chat names its previous engine choice and opens a new draft", async () => {
  const open = vi.fn();
  mount({
    onNewChat: open,
    startedOn: {
      kind: "retired",
      id: instance.lane,
      engine: "codex",
      pays: "gateway-key",
      via: { kind: "gateway", name: "gateway.test" },
      label: "Codex with the gateway key via gateway.test",
    },
    catalog: { lanes: [] },
  });
  expect(
    await screen.findByText(/This chat started on Codex with the gateway key via gateway.test/),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  expect(open).toHaveBeenCalledOnce();
});
