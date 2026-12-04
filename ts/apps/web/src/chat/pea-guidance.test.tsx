// @vitest-environment jsdom
// When a chat cannot answer, Pea says why in the transcript and the message carries its fix.
// Pure derivation first, then the message drawn alone, then the real chat pane over fixture readings.
import { projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { Schema } from "effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ReactNode } from "react";
import { readingKey } from "@pe/agent-contracts";
import {
  ItemRef,
  LaneId,
  LaneNeed,
  laneNeedAct,
  SessionRef,
  SessionView,
  type Lane,
  type Lanes,
  type SessionLane,
} from "@pe/agent-contracts/pea-session";
import { endedChatSentence, laneRefusal, laneTitle } from "#/host/agent-lanes";
import { peReadings, type Readings } from "#/host/resource-stream";
import { resetAgentSettingsStoreForTests } from "#/machine/agent-settings";
import { laneActLabel } from "#/machine/provider-model";
import { PaneActionSlots } from "#/shell/contributions";
import { CHAT_SEEDS } from "../design-system/chat-examples";
import { ChatDrawing } from "./chat-drawing";
import { guidanceOf, PeaGuidance } from "./pea-guidance";

const door = vi.hoisted(() => vi.fn());
const openSettings = vi.hoisted(() => vi.fn());
vi.mock("#/host/pe-client", () => ({ peClient: { call: door } }));
vi.mock("#/machine/os-notices", () => ({ useThreadPresence() {} }));
vi.mock("#/shell/places-navigation", () => ({
  useShellNavigation: () => ({ open: openSettings, workLink: () => undefined }),
}));

afterEach(() => {
  cleanup();
  door.mockReset();
  openSettings.mockReset();
  resetAgentSettingsStoreForTests();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const SETTINGS = {
  spec: { source: { tag: "fixture", commit: "fixture" }, general: [], drivers: [] },
  values: {},
  instances: [],
  providers: [],
};
const model = { model: "fixture", label: "Fixture" };
const lane = (
  id: string,
  engine: Lane["engine"],
  pays: Lane["pays"],
  state: Lane["state"],
  gateway?: string,
): Lane => ({
  id: LaneId.make(id),
  engine,
  pays,
  via: gateway
    ? { kind: "gateway", name: projectGatewayOrigin(`https://${gateway}`) }
    : { kind: "direct" },
  state,
});
const ready = (id: string, engine: Lane["engine"], pays: Lane["pays"], gateway?: string) =>
  lane(id, engine, pays, { is: "ready", models: [model] }, gateway);
const needs = (
  id: string,
  engine: Lane["engine"],
  pays: Lane["pays"],
  why: LaneNeed,
  gateway?: string,
) => lane(id, engine, pays, { is: "needs", why }, gateway);
const identity = ({ state: _state, ...rest }: Lane) => rest;
const ref = SessionRef.make("chat");
const run = { thread: ref, turn: "turn-1" };
const chatOn = (started: SessionLane, extra: Partial<SessionView> = {}): SessionView => ({
  ref,
  title: "Duct sizing on Level 3",
  environment: "fixture-env",
  lineage: { root: ref },
  model: { model: model.model, lane: started },
  runs: [],
  delivery: { busy: false },
  items: [],
  children: [],
  background: [],
  queued: [],
  ...extra,
});

function withRouter(children: ReactNode) {
  const root = createRootRoute({
    validateSearch: (raw: Record<string, unknown>) => ({
      thread: typeof raw.thread === "string" ? raw.thread : undefined,
    }),
    component: () => <Outlet />,
  });
  const router = createRouter({
    routeTree: root.addChildren(
      ["/pea", "/settings"].map((path) =>
        createRoute({ getParentRoute: () => root, path, component: () => children }),
      ),
    ),
    history: createMemoryHistory({ initialEntries: ["/pea"] }),
  });
  render(<RouterProvider router={router} />);
  return router;
}

// ── The derivation ──────────────────────────────────────────────────────────────────────────

test("a ready chat, and a draft on a ready way, hear nothing from Pea", () => {
  const codex = ready("codex", "codex", "subscription");
  expect(
    guidanceOf({ lanes: [codex], session: chatOn({ kind: "live", ...identity(codex) }) }),
  ).toBeUndefined();
  expect(guidanceOf({ lanes: [codex], choice: { lane: codex.id, model: "x" } })).toBeUndefined();
  expect(guidanceOf({ lanes: undefined, choice: undefined })).toBeUndefined();
});

test("retired, from before lanes, unknown, and withdrawn chats all end with New chat", () => {
  const withdrawn = ready("withdrawn", "codex", "personal-key");
  const others = [ready("other", "claude", "subscription")];
  const ended: SessionLane[] = [
    { kind: "retired", ...identity(withdrawn) },
    { kind: "legacy", id: LaneId.make("old"), engine: "codex" },
    { kind: "unknown", id: LaneId.make("lost") },
    { kind: "live", ...identity(withdrawn) },
  ];
  for (const started of ended)
    expect(guidanceOf({ lanes: others, session: chatOn(started) })).toEqual({
      kind: "ended",
      lane: started,
    });
});

test("a refused turn is the one Pea's message explains; a turn that never failed is not", () => {
  const broke = needs("claude-firm", "claude", "firm-key", "out-of-credit");
  const started = { kind: "live", ...identity(broke) } as const;
  const failed = chatOn(started, { runs: [{ ref: run, ordinal: 1, phase: "failed" }] });
  expect(guidanceOf({ lanes: [broke], session: failed })).toMatchObject({
    kind: "blocked",
    failed: run,
  });
  const done = chatOn(started, { runs: [{ ref: run, ordinal: 2, phase: "completed" }] });
  expect(guidanceOf({ lanes: [broke], session: done })).not.toHaveProperty("failed");
});

test("nothing ready leads with the person's quickest own fix and lists every other way", () => {
  const lanes = [
    needs("claude-firm", "claude", "firm-key", "key-missing"),
    lane("codex-off", "codex", "subscription", { is: "off" }),
    needs("codex-key", "codex", "personal-key", "key-missing"),
    needs("codex-sub", "codex", "subscription", "not-installed"),
    needs("claude-sub", "claude", "subscription", "not-signed-in"),
  ];
  const order = (choice?: string) => {
    const guidance = guidanceOf({
      lanes,
      ...(choice && { choice: { lane: LaneId.make(choice), model: "x" } }),
    });
    if (guidance?.kind !== "setup") throw Error(`Expected setup guidance, got ${guidance?.kind}`);
    return guidance.lanes.map(({ id }) => id);
  };
  expect(order()).toEqual(["claude-sub", "codex-sub", "codex-key", "codex-off", "claude-firm"]);
  // The draft's own pick leads when the person can fix it.
  expect(order("codex-key")[0]).toBe("codex-key");
});

// ── The message ─────────────────────────────────────────────────────────────────────────────

test.each(LaneNeed.literals)(
  "%s: Pea says the table's sentence and the fix it derives works",
  async (why) => {
    door.mockResolvedValue(SETTINGS);
    const broke = needs(
      "broke",
      "codex",
      why === "key-missing" ? "personal-key" : "subscription",
      why,
    );
    const guidance = guidanceOf({
      lanes: [broke],
      session: chatOn({ kind: "live", ...identity(broke) }),
    })!;
    const router = withRouter(
      <PeaGuidance
        guidance={guidance}
        started="fixture"
        onNewChat={vi.fn()}
        onUse={vi.fn()}
        onChooseModel={vi.fn()}
      />,
    );
    expect(await screen.findByText(`I can't answer through ${laneTitle(broke)}.`)).toBeTruthy();
    expect(screen.getByText(laneRefusal(broke)!)).toBeTruthy();
    const act_ = laneNeedAct(why, broke.pays);
    fireEvent.click(screen.getByRole("button", { name: laneActLabel[act_] }));
    if (act_ === "install" || act_ === "sign-in" || act_ === "check-again")
      await waitFor(() =>
        expect(door.mock.calls[0]?.slice(0, 2)).toEqual([
          "agent-settings.act",
          { body: { kind: act_, instanceId: broke.id } },
        ]),
      );
    if (act_ === "add-key" || act_ === "fix-gateway") {
      expect(openSettings).toHaveBeenCalledExactlyOnceWith(
        expect.any(Function),
        "settings",
        { section: "pea", lane: broke.id },
        {},
      );
      expect(door).not.toHaveBeenCalled();
    } else {
      expect(openSettings).not.toHaveBeenCalled();
    }
    expect(router.state.location.pathname).toBe("/pea");
  },
);

test("a switched-off engine can be switched on without leaving the chat", async () => {
  door.mockResolvedValue(SETTINGS);
  const off = lane("codex", "codex", "subscription", { is: "off" });
  const router = withRouter(
    <PeaGuidance
      guidance={guidanceOf({ lanes: [off], session: chatOn({ kind: "live", ...identity(off) }) })!}
      started="fixture"
      onNewChat={vi.fn()}
      onUse={vi.fn()}
      onChooseModel={vi.fn()}
    />,
  );
  expect(await screen.findByText("Switched off in Settings.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Switch on" }));
  await waitFor(() =>
    expect(door).toHaveBeenCalledWith(
      "agent-settings.act",
      {
        body: { kind: "enable-provider", instanceId: off.id, enabled: true },
      },
      undefined,
    ),
  );
  expect(openSettings).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe("/pea");
});

test("a chat from before lanes says so and offers New chat", async () => {
  const onNewChat = vi.fn();
  const started = { kind: "legacy", id: LaneId.make("old"), engine: "codex" } as const;
  withRouter(
    <PeaGuidance
      guidance={guidanceOf({ lanes: [], session: chatOn(started) })!}
      started="fixture"
      onNewChat={onNewChat}
      onUse={vi.fn()}
      onChooseModel={vi.fn()}
    />,
  );
  expect(await screen.findByText(endedChatSentence(started))).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  expect(onNewChat).toHaveBeenCalledWith();
});

test("a draft on a way that cannot answer can point at one that can", async () => {
  const onUse = vi.fn();
  const broke = needs("codex-sub", "codex", "subscription", "not-signed-in");
  const works = ready("claude-firm", "claude", "firm-key");
  withRouter(
    <PeaGuidance
      guidance={guidanceOf({ lanes: [broke, works], choice: { lane: broke.id, model: "x" } })!}
      onNewChat={vi.fn()}
      onUse={onUse}
      onChooseModel={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: `Use ${laneTitle(works)}` }));
  expect(onUse).toHaveBeenCalledWith({ lane: works.id, model: model.model });
});

// ── The chat pane ───────────────────────────────────────────────────────────────────────────

function mountChat({ lanes, session }: { lanes: Lanes; session?: SessionView }) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  type Accept = Parameters<Readings["subscribe"]>[1];
  const listeners = new Map<string, Set<Accept>>();
  let current = lanes;
  const encode = Schema.encodeSync(SessionView);
  vi.spyOn(peReadings, "subscribe").mockImplementation((request, accept) => {
    const key = readingKey(request);
    const set = listeners.get(key) ?? new Set<Accept>();
    set.add(accept);
    listeners.set(key, set);
    if (request.kind === "agent-session" && session && request.session === session.ref)
      accept({ key, kind: "snapshot", value: encode(session) });
    if (request.kind === "agent-lanes") accept({ key, kind: "snapshot", value: current });
    if (request.kind === "agent-composer-commands") accept({ key, kind: "snapshot", value: [] });
    return () => set.delete(accept);
  });
  door.mockImplementation(async (id: string, { body }: { body?: { model?: string } } = {}) => {
    if (id === "agent-settings.get" || id === "agent-settings.act") return SETTINGS;
    if (id === "agent-session.set-model") return { ok: true, value: body };
    if (id === "agent-session.send") return { ok: true, value: { session: ref } };
    throw new Error(`unexpected ${id}`);
  });
  const root = createRootRoute({
    validateSearch: (raw: Record<string, unknown>) => ({
      thread: typeof raw.thread === "string" ? raw.thread : undefined,
    }),
    component: () => (
      <PaneActionSlots>
        <ChatDrawing
          ctx={{
            value: { state: "ready", value: CHAT_SEEDS.attach.readings },
          }}
        />
      </PaneActionSlots>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: [session ? `/?thread=${session.ref}` : "/"] }),
  });
  const registry = AtomRegistry.make();
  render(
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
  );
  const emit = async (next: Lanes) => {
    current = next;
    const key = readingKey({ kind: "agent-lanes" });
    await act(async () => {
      for (const accept of listeners.get(key) ?? []) accept({ key, kind: "snapshot", value: next });
    });
  };
  const box = async () =>
    (await screen.findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement;
  return { router, emit, box, registry };
}

const gatewayKey = needs(
  "claude-aperture",
  "claude",
  "gateway-key",
  "gateway-no-model",
  "aperture",
);
const firmKey = ready("claude-firm", "claude", "firm-key");

test("a coworker's chat names the firm, continues in a new chat on a way that works, and the draft arrives there", async () => {
  const { router, box, registry } = mountChat({
    lanes: { default: { lane: gatewayKey.id, model: model.model }, lanes: [gatewayKey, firmKey] },
    session: chatOn({ kind: "live", ...identity(gatewayKey) }),
  });
  try {
    const message = await box();
    fireEvent.change(message, { target: { value: "Resize those three" } });
    expect(
      await screen.findByText(`I can't answer through ${laneTitle(gatewayKey)}.`),
    ).toBeTruthy();
    expect(
      screen.getByText("https://aperture offers no Claude model. Your firm must set one up."),
    ).toBeTruthy();
    fireEvent.keyDown(message, { key: "Enter", ctrlKey: true });
    expect(door).not.toHaveBeenCalledWith("agent-session.send", expect.anything());
    expect(message.value).toBe("Resize those three");
    fireEvent.click(screen.getByRole("button", { name: `New chat on ${laneTitle(firmKey)}` }));
    await waitFor(() => expect(router.state.location.search.thread).toBeUndefined());
    expect((await box()).value).toBe("Resize those three");
    // The new draft is on the way that works, so Pea has nothing to say; and where new chats start
    // stays the reading's default, which only Settings moves.
    await waitFor(() => expect(screen.queryByText(/I can't answer/)).toBeNull());
    expect(door).not.toHaveBeenCalledWith("agent-session.set-model", expect.anything());
  } finally {
    act(cleanup);
    registry.dispose();
  }
});

test("a chat whose model is withdrawn while its setup works says so and opens its own picker", async () => {
  const works = lane("codex-sub", "codex", "subscription", {
    is: "ready",
    models: [{ model: "newer", label: "Newer model" }],
  });
  const { box, registry } = mountChat({
    lanes: { lanes: [works] },
    session: chatOn({ kind: "live", ...identity(works) }),
  });
  try {
    const message = await box();
    fireEvent.change(message, { target: { value: "Keep going" } });
    expect(
      await screen.findByText(`${model.model} is no longer offered by ${laneTitle(works)}.`),
    ).toBeTruthy();
    fireEvent.keyDown(message, { key: "Enter", ctrlKey: true });
    expect(door).not.toHaveBeenCalledWith("agent-session.send", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Choose another model" }));
    fireEvent.click(await screen.findByRole("option", { name: "Newer model" }));
    await waitFor(() =>
      expect(door).toHaveBeenCalledWith(
        "agent-session.set-model",
        expect.objectContaining({ body: expect.objectContaining({ model: "newer" }) }),
      ),
    );
  } finally {
    act(cleanup);
    registry.dispose();
  }
});

test("Pea's message goes when the reading changes, and only the typed text is sent", async () => {
  const { emit, box, registry } = mountChat({
    lanes: { default: { lane: gatewayKey.id, model: model.model }, lanes: [gatewayKey, firmKey] },
    session: chatOn({ kind: "live", ...identity(gatewayKey) }),
  });
  try {
    const message = await box();
    fireEvent.change(message, { target: { value: "Resize those three" } });
    await screen.findByText(/Your firm must set one up/);
    await emit({
      default: { lane: gatewayKey.id, model: model.model },
      lanes: [{ ...gatewayKey, state: { is: "needs", why: "gateway-unreachable" } }, firmKey],
    });
    expect(await screen.findByText("https://aperture did not answer.")).toBeTruthy();
    expect(screen.queryByText(/Your firm must set one up/)).toBeNull();
    await emit({
      default: { lane: gatewayKey.id, model: model.model },
      lanes: [{ ...gatewayKey, state: { is: "ready", models: [model] } }, firmKey],
    });
    await waitFor(() => expect(screen.queryByText(/I can't answer/)).toBeNull());
    expect(message.value).toBe("Resize those three");
    fireEvent.keyDown(message, { key: "Enter", ctrlKey: true });
    await waitFor(() =>
      expect(door).toHaveBeenCalledWith(
        "agent-session.send",
        expect.objectContaining({
          body: expect.objectContaining({ text: "Resize those three" }),
        }),
      ),
    );
    const sent = JSON.stringify(door.mock.calls.filter(([id]) => id === "agent-session.send"));
    expect(sent).not.toMatch(/answer through|aperture did not/);
  } finally {
    act(cleanup);
    registry.dispose();
  }
});

test("a turn refused for credit reads as that cause once, not as an engine problem", async () => {
  const broke = needs("claude-firm", "claude", "firm-key", "out-of-credit");
  const { registry } = mountChat({
    lanes: { lanes: [broke] },
    session: chatOn(
      { kind: "live", ...identity(broke) },
      {
        runs: [{ ref: run, ordinal: 3, phase: "failed" }],
        items: [
          {
            kind: "user",
            ref: ItemRef.make("ask"),
            run,
            text: "Size the mains",
            attachments: [],
            context: {},
          },
          {
            kind: "notice",
            ref: ItemRef.make("said"),
            run,
            text: "The engine reported a problem.",
          },
          {
            kind: "notice",
            ref: ItemRef.make("error"),
            run,
            text: "The engine reported a problem.",
          },
        ],
      },
    ),
  });
  try {
    expect(await screen.findByText(`I couldn't answer through ${laneTitle(broke)}.`)).toBeTruthy();
    expect(screen.getAllByText("Your firm must top up its API key.")).toHaveLength(1);
    expect(screen.queryByText("The engine reported a problem.")).toBeNull();
    expect(screen.getByText("Size the mains")).toBeTruthy();
  } finally {
    act(cleanup);
    registry.dispose();
  }
});

test("nothing ready on first run: Pea's message is the setup and the composer stays a composer", async () => {
  const { box, registry } = mountChat({
    lanes: {
      lanes: [
        needs("codex-sub", "codex", "subscription", "not-installed"),
        needs("claude-sub", "claude", "subscription", "not-installed"),
      ],
    },
  });
  try {
    const message = await box();
    fireEvent.change(message, { target: { value: "Hello" } });
    const setup = await screen.findByRole("status", { name: "Pea setup" });
    expect(setup.textContent).toContain("Hi, I'm Pea.");
    // The picker's own list: one section per engine that is not installed, each with its fix.
    const list = within(setup).getByRole("listbox", { name: "Ways to answer" });
    expect(within(list).getByText("Codex is not installed.")).toBeTruthy();
    expect(within(list).getByText("Claude is not installed.")).toBeTruthy();
    expect(within(setup).getAllByRole("button", { name: "Install engine" })).toHaveLength(2);
    expect(message.value).toBe("Hello");
  } finally {
    act(cleanup);
    registry.dispose();
  }
});

test("a retired gateway chat offers Choose a setup and carries the draft into it", async () => {
  const gone = ready("gone", "codex", "gateway-key", "gateway.test");
  const { router, box, registry } = mountChat({
    lanes: { lanes: [ready("codex", "codex", "subscription")] },
    session: chatOn({ kind: "retired", ...identity(gone) }),
  });
  try {
    fireEvent.change(await box(), { target: { value: "Keep this" } });
    expect(
      await screen.findByText(endedChatSentence({ kind: "retired", ...identity(gone) })),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose a setup" }));
    await waitFor(() => expect(router.state.location.search.thread).toBeUndefined());
    expect((await box()).value).toBe("Keep this");
  } finally {
    act(cleanup);
    registry.dispose();
  }
});

test("a retired firm setup opens the setup picker and carries the unsent draft", async () => {
  const gone = ready("old-firm", "codex", "firm-key");
  const current = ready("new-firm", "codex", "firm-key");
  const { router, box, registry } = mountChat({
    lanes: { lanes: [current] },
    session: chatOn({ kind: "retired", ...identity(gone) }),
  });
  try {
    fireEvent.change(await box(), { target: { value: "Keep this" } });
    fireEvent.click(await screen.findByRole("button", { name: "Choose a setup" }));
    await waitFor(() => expect(router.state.location.search.thread).toBeUndefined());
    expect((await box()).value).toBe("Keep this");
    expect(await screen.findByRole("dialog")).toBeTruthy();
  } finally {
    act(cleanup);
    registry.dispose();
  }
});
