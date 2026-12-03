// @vitest-environment jsdom
import { projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRoute,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { DateTime, Schema } from "effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { readingKey, routeAddress, threadSearchDefault } from "@pe/agent-contracts";
import {
  LaneId,
  type Lane,
  type LaneChoice,
  type Model,
  ItemRef,
  SessionItemUpdate,
  SessionRef,
  SessionRow,
  SessionView,
} from "@pe/agent-contracts/pea-session";
import { peReadings, type Readings } from "../host/resource-stream";
import { PaneActionSlots, usePaneActionSlot } from "#/shell/contributions";
import { ChatDrawing, ThreadsDrawing } from "./chat-drawing";
import { CHAT_SEEDS } from "../design-system/chat-examples";
import { resetAgentSettingsStoreForTests } from "#/machine/agent-settings";
import { useDestination } from "#/navigation/state";
import { useAddressVisit } from "#/route/address-transport";

const door = vi.hoisted(() => vi.fn());
vi.mock("#/host/pe-client", () => ({ peClient: { call: door } }));
vi.mock("#/machine/os-notices", () => ({ useThreadPresence() {} }));

afterEach(() => {
  cleanup();
  door.mockReset();
  resetAgentSettingsStoreForTests();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const readyLane = (
  choice: LaneChoice,
  engine: Lane["engine"],
  models: readonly [Model, ...Model[]],
): Lane => ({
  id: choice.lane,
  engine,
  pays: "subscription",
  via: { kind: "direct" },
  state: { is: "ready", models },
});

test.each(["saved address", "saved Settings address", "held action link"])(
  "a missing chat from a %s opens a new draft",
  async (source) => {
    const thread = "retired-chat";
    const link = routeAddress("chat").link({}, { thread });
    const model = { instanceId: "codex", model: "fixture" };
    const choice = { lane: LaneId.make(model.instanceId), model: model.model };
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    door.mockResolvedValue({
      spec: { source: { tag: "fixture", commit: "fixture" }, general: [], drivers: [] },
      values: {},
      instances: [],
      providers: [
        {
          id: model.instanceId,
          driver: "codex",
          label: "Codex",
          displayName: "Codex",
          mark: "codex",
          enabled: true,
          installed: true,
          status: "Ready",
          values: {},
          environment: [],
          inference: { credential: "firm-key", gateway: null, pending: false },
        },
      ],
    });
    const stream = vi.spyOn(peReadings, "subscribe").mockImplementation((request, accept) => {
      const key = readingKey(request);
      if (request.kind === "agent-session") accept({ key, kind: "snapshot", value: null });
      if (request.kind === "agent-lanes")
        accept({
          key,
          kind: "snapshot",
          value: {
            default: choice,
            lanes: [readyLane(choice, "codex", [{ model: choice.model, label: "Fixture" }])],
          },
        });
      return () => {};
    });
    const root = createRootRoute({
      validateSearch: (raw) => ({
        thread: typeof raw.thread === "string" ? raw.thread : undefined,
      }),
      component: () => {
        const go = useDestination();
        const visit = useAddressVisit();
        return (
          <>
            <button onClick={() => go(link, visit())}>Open held action chat</button>
            <Outlet />
          </>
        );
      },
    });
    const chatPane = () => (
      <PaneActionSlots>
        <ChatDrawing
          ctx={{
            value: { state: "ready", value: CHAT_SEEDS.attach.readings },
          }}
        />
      </PaneActionSlots>
    );
    const start =
      source === "saved Settings address"
        ? `/settings?thread=${thread}`
        : source === "saved address"
          ? link
          : "/pea";
    const router = createRouter({
      routeTree: root.addChildren(
        ["/pea", "/settings"].map((path) =>
          createRoute({ getParentRoute: () => root, path, component: chatPane }),
        ),
      ),
      history: createMemoryHistory({ initialEntries: [start] }),
    });
    const registry = AtomRegistry.make();
    try {
      render(
        <RegistryContext.Provider value={registry}>
          <RouterProvider router={router} />
        </RegistryContext.Provider>,
      );
      if (source === "held action link") {
        fireEvent.click(await screen.findByRole("button", { name: "Open held action chat" }));
      }
      const notice = await screen.findByText(
        "This chat is unavailable, so Pea opened a new draft.",
      );
      expect(notice).toBeTruthy();
      expect(router.state.location.pathname).toBe(new URL(start, "http://localhost").pathname);
      expect(router.state.location.search.thread).toBeUndefined();
      expect(await screen.findByRole("textbox", { name: "Message" })).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(
        stream.mock.calls.filter(([request]) => request.kind === "agent-session"),
      ).toHaveLength(1);
    } finally {
      cleanup();
      registry.dispose();
    }
  },
);

test("T3 pane picks models, stops busy work, and reopens the parent's draft", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const parent = SessionRef.make("parent");
  const child = SessionRef.make("child");
  const run = { thread: parent, turn: "first-run" };
  const original = { lane: LaneId.make("instance-one"), model: "first-model" };
  const alternate = { lane: LaneId.make("instance-two"), model: "other-model" };
  const models: [Model, Model, Model] = [
    { model: original.model, label: "First model" },
    {
      model: "same-engine",
      label: "Same engine model",
    },
    {
      model: alternate.model,
      label: "Other model",
      traits: [
        {
          kind: "select",
          id: "effort",
          label: "Effort",
          defaultValue: "low",
          choices: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
        {
          kind: "select",
          id: "tier",
          label: "Service Tier",
          defaultValue: "default",
          choices: [
            { id: "default", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
        },
      ],
    },
  ];
  const lanes = [
    readyLane(original, "codex", [models[0], models[1]]),
    readyLane(alternate, "claude", [models[2]]),
  ];
  const { state: _status, ...identity } = lanes[0]!;
  const defaultModel = original;
  const children = [
    { ref: child, title: "Duct study", phase: "running", kind: "subagent" },
    { ref: SessionRef.make("sizing"), title: "Sizing", phase: "completed", kind: "delegated" },
  ] as const;
  const snapshotOf = (ref: SessionRef, extra?: Partial<SessionView>): SessionView => ({
    ref,
    title: "Project conversation",
    environment: "fixture-env",
    lineage: { root: parent },
    model: { ...original, lane: { kind: "live", ...identity } },
    runs: [],
    items: [],
    children: [],
    background: [],
    queued: [],
    delivery: { busy: false },
    ...extra,
  });
  const sessions = new Map([
    [parent, snapshotOf(parent)],
    [
      child,
      snapshotOf(child, {
        title: "Duct study",
        lineage: { root: parent, parent, parentTitle: "Project conversation", kind: "subagent" },
        items: [{ kind: "notice", ref: ItemRef.make("child-note"), text: "Child transcript" }],
      }),
    ],
  ]);
  const roster = Schema.encodeSync(Schema.Array(SessionRow))([
    {
      ref: parent,
      title: "Project conversation",
      root: parent,
      kind: "thread",
      phase: "idle",
      updatedAt: DateTime.makeUnsafe(0),
      archived: false,
      pinned: false,
      shelf: "active",
      autoSettle: true,
    },
    {
      ref: child,
      title: "Duct study",
      root: parent,
      parent,
      kind: "subagent",
      phase: "running",
      updatedAt: DateTime.makeUnsafe(1),
      archived: false,
      pinned: false,
      shelf: "active",
      autoSettle: true,
    },
  ]);
  type Accept = Parameters<Readings["subscribe"]>[1];
  const subscribers = new Map<string, Set<Accept>>();
  const encode = Schema.encodeSync(SessionView);
  const stream = vi.spyOn(peReadings, "subscribe").mockImplementation((request, accept) => {
    const key = readingKey(request);
    const listeners = subscribers.get(key) ?? new Set<Accept>();
    subscribers.set(key, listeners);
    listeners.add(accept);
    if (request.kind === "agent-sessions") accept({ key, kind: "snapshot", value: roster });
    if (request.kind === "agent-session")
      accept({ key, kind: "snapshot", value: encode(sessions.get(request.session)!) });
    if (request.kind === "agent-lanes")
      accept({ key, kind: "snapshot", value: { default: defaultModel, lanes } });
    if (request.kind === "agent-composer-commands")
      accept({
        key,
        kind: "snapshot",
        value:
          request.lane === alternate.lane
            ? [
                { kind: "skill", name: "fixture-review", description: "Review the fixture" },
                { kind: "command", name: "compact" },
              ]
            : [],
      });
    return () => {
      listeners.delete(accept);
    };
  });
  const key = readingKey({ kind: "agent-session", session: parent });
  const emit = (frame: Parameters<Accept>[0]) => {
    for (const accept of subscribers.get(key) ?? []) accept(frame);
  };
  const publish = (delta: Partial<SessionView>) => {
    const next = { ...sessions.get(parent)!, ...delta };
    sessions.set(parent, next);
    emit({ key, kind: "snapshot", value: encode(next) });
  };
  door.mockImplementation(async (id: string, { body }) => {
    if (id === "agent-settings.get")
      return {
        spec: { source: { tag: "fixture", commit: "fixture" }, general: [], drivers: [] },
        values: {},
        instances: [],
        providers: [
          {
            id: alternate.lane,
            driver: "codex",
            label: "Codex",
            displayName: "Other instance",
            mark: "codex",
            enabled: true,
            installed: true,
            status: "Ready",
            canSignIn: true,
            canSignOut: false,
            canInstall: false,
            canUpdate: false,
            values: {},
            environment: [],
            inference: {
              credential: "firm-key",
              gateway: "https://gw.firm.example",
              pending: false,
            },
          },
        ],
      };
    if (id === "agent-session.set-model") {
      const { session, ...selection } = body;
      expect(session).toBe(parent);
      expect(selection).not.toHaveProperty("instanceId");
      const choice = { lane: original.lane, ...selection };
      publish({ model: { ...choice, lane: { kind: "live", ...identity } } });
      return { ok: true, value: choice };
    }
    if (id === "agent-session.send") {
      if (body.delivery.kind !== "send")
        return {
          ok: false,
          refusal: "stale",
          detail: "Pea’s turn changed. Your draft stayed here.",
        };
      publish({
        delivery: { busy: true, run, attempt: "attempt" },
        runs: [{ ref: run, ordinal: 1, phase: "running" }],
        children,
        background: [{ id: "task", title: "Review", phase: "waiting" }],
      });
      emit({
        key,
        kind: "event",
        value: Schema.encodeSync(SessionItemUpdate)({
          kind: "item",
          ordinal: 0,
          item: {
            kind: "assistant",
            ref: ItemRef.make("reply"),
            run,
            text: "Working on the design",
            streaming: true,
          },
        }),
      });
      return { ok: true, value: { session: parent, run } };
    }
    if (id === "agent-session.cancel") {
      expect(body).toEqual({ session: parent, target: { run, attempt: "attempt" } });
      publish({
        delivery: { busy: false },
        runs: [{ ref: run, ordinal: 2, phase: "interrupted" }],
      });
      return { ok: true, value: { stopped: [run] } };
    }
    throw Error(`Unexpected door ${id}`);
  });

  const handle = {
    value: { state: "ready" as const, value: CHAT_SEEDS.attach.readings },
    page: {
      read: () => ({ threadSearch: threadSearchDefault(), threadSort: "" as const }),
      query() {},
    },
  };
  const registry = AtomRegistry.make();
  function Drawings() {
    const slot = usePaneActionSlot();
    return (
      <>
        <header>
          {slot("threads")}
          {slot("chat")}
        </header>
        <aside>
          <ThreadsDrawing ctx={handle} />
        </aside>
        <main>
          <ChatDrawing ctx={handle} />
        </main>
      </>
    );
  }
  const router = createRouter({
    routeTree: createRootRoute({
      validateSearch: (raw) => ({
        thread: typeof raw.thread === "string" ? raw.thread : undefined,
      }),
      component: () => (
        <RegistryContext.Provider value={registry}>
          <PaneActionSlots>
            <Drawings />
          </PaneActionSlots>
        </RegistryContext.Provider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/?thread=parent"] }),
  });

  try {
    await router.load();
    render(<RouterProvider router={router} />);
    await waitFor(() =>
      expect(stream.mock.calls.map(([request]) => request.kind)).toContain("agent-sessions"),
    );
    const picker = () => screen.getByRole("button", { name: /^Choose a model/ });
    await waitFor(() => expect(picker().textContent).toContain("First model"));
    expect(
      screen.queryByRole("button", { name: /^Subagents: \d+ subagents, \d+ running$/ }),
    ).toBeNull();
    // An existing thread opens directly on its own models.
    fireEvent.click(picker());
    expect(await screen.findByRole("option", { name: "First model", selected: true })).toBeTruthy();
    expect(screen.getAllByText("Codex · Your subscription")[0]).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Other|Unavailable/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "Same engine model" }));
    expect(door).toHaveBeenCalledWith("agent-session.set-model", {
      body: { session: parent, model: "same-engine" },
    });
    await waitFor(() => expect(picker().textContent).toContain("Same engine model"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    const message = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(message, { target: { value: "Inspect the duct layout" } });
    fireEvent.keyDown(message, { key: "Enter" });
    expect(await screen.findByText("Working on the design")).toBeTruthy();
    expect(
      screen
        .getAllByRole("status")
        .some((status) => status.querySelector('[data-run-mark="working"]')),
    ).toBe(true);
    expect(screen.getByText("Review").nextElementSibling?.textContent).toBe("waiting");
    await waitFor(() => expect((message as HTMLTextAreaElement).value).toBe(""));

    fireEvent.change(message, { target: { value: "Unsent parent draft" } });
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    const canInterrupt = () =>
      expect(
        screen.getByRole("button", { name: "Interrupt and send" }).getAttribute("aria-disabled"),
      ).toBeNull();
    fireEvent.keyDown(message, { key: "Enter" });
    await waitFor(canInterrupt);
    expect(door).toHaveBeenLastCalledWith("agent-session.send", {
      body: expect.objectContaining({ delivery: { kind: "interrupt", run, attempt: "attempt" } }),
    });
    fireEvent.keyDown(message, { key: "Enter", ctrlKey: true });
    await waitFor(canInterrupt);
    expect(door).toHaveBeenLastCalledWith("agent-session.send", {
      body: expect.objectContaining({ delivery: { kind: "queue" } }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await screen.findByRole("button", { name: "Send" });
    expect((message as HTMLTextAreaElement).value).toBe("Unsent parent draft");
    fireEvent.click(
      await screen.findByRole("button", { name: /^Subagents: \d+ subagents, \d+ running$/ }),
    );
    const childrenList = within(await screen.findByRole("listbox", { name: "Subagents" }));
    expect(childrenList.getByText("1 running")).toBeTruthy();
    expect(childrenList.getByRole("option", { name: /Sizing.*completed/ })).toBeTruthy();
    fireEvent.click(childrenList.getByRole("option", { name: /Duct study.*running/ }));
    expect(await screen.findByText("Child transcript")).toBeTruthy();
    const breadcrumb = within(screen.getByRole("group", { name: "Session lineage" }));
    expect(breadcrumb.getByRole("button", { name: "Project conversation" })).toBeTruthy();
    expect(breadcrumb.getByText("Duct study")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe(
      "",
    );
    fireEvent.click(breadcrumb.getByRole("button", { name: "Project conversation" }));
    await waitFor(() => {
      expect(router.state.location.search.thread).toBe(parent);
      expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe(
        "Unsent parent draft",
      );
    });
    expect(
      stream.mock.calls.some(
        ([request]) => request.kind === "agent-session" && request.session === child,
      ),
    ).toBe(true);
    await act(() => router.navigate({ to: "/", search: { thread: undefined } }));
    await waitFor(() => expect(picker().textContent).toContain("First model"));
    // One walk down the ladder: the model (its engine and payer with it), reasoning, fast.
    fireEvent.click(picker());
    fireEvent.click(await screen.findByRole("option", { name: /Other model/ }));
    await waitFor(() => expect(picker().textContent).toContain("Other model"));
    expect(await screen.findByRole("option", { name: "Low", selected: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "High" }));
    await waitFor(() => expect(picker().textContent).toContain("High"));
    fireEvent.click(await screen.findByRole("option", { name: "fast" }));
    const newMessage = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    fireEvent.change(newMessage, { target: { value: "/review" } });
    await screen.findByRole("option", { name: "/fixture-review" });
    expect(screen.queryByRole("option", { name: "/compact" })).toBeNull();
    fireEvent.keyDown(newMessage, { key: "Tab" });
    expect(newMessage.value).toBe("/fixture-review ");
    fireEvent.keyDown(newMessage, { key: "Enter" });
    await waitFor(() =>
      expect(door).toHaveBeenLastCalledWith("agent-session.send", {
        body: expect.objectContaining({
          text: "/fixture-review",
          context: expect.objectContaining({ skill: "fixture-review" }),
          model: {
            ...alternate,
            options: [
              { id: "effort", value: "high" },
              { id: "tier", value: "fast" },
            ],
          },
        }),
      }),
    );
    expect(door.mock.calls.map(([id]) => id).filter((id) => id !== "agent-settings.get")).toEqual([
      "agent-session.set-model",
      "agent-session.send",
      "agent-session.send",
      "agent-session.send",
      "agent-session.cancel",
      // A draft's picks stay with the draft: none reaches the host.
      "agent-session.send",
    ]);
  } finally {
    act(cleanup);
    registry.dispose();
    door.mockReset();
  }
});

test("running thread and pending/failed first send keep composer and Stop when no engine can answer (Item 3)", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const runningThread = SessionRef.make("running-thread");
  const run = { thread: runningThread, turn: "active-run" };
  const initialModel = { lane: LaneId.make("codex"), model: "gpt-5.4" };
  const offered = [
    readyLane(initialModel, "codex", [{ model: initialModel.model, label: "GPT-5.4" }]),
  ];
  const blocked: Lane[] = [
    {
      ...offered[0]!,
      state: {
        is: "needs",
        why: "gateway-unreachable",
      },
    },
  ];
  const { state: _status, ...identity } = offered[0]!;
  const encode = Schema.encodeSync(SessionView);
  const session: SessionView = {
    ref: runningThread,
    title: "Running thread",
    environment: "fixture-env",
    lineage: { root: runningThread },
    model: { ...initialModel, lane: { kind: "live", ...identity } },
    delivery: { busy: true, run, attempt: "attempt" },
    runs: [{ ref: run, ordinal: 3, phase: "running" }],
    items: [],
    children: [],
    background: [],
    queued: [],
  };

  type Accept = Parameters<Readings["subscribe"]>[1];
  const subscribers = new Map<string, Set<Accept>>();
  let currentModels: Lane[] = offered;
  let gatewayUnreachable = false;

  vi.spyOn(peReadings, "subscribe").mockImplementation((request, accept) => {
    const key = readingKey(request);
    const listeners = subscribers.get(key) ?? new Set<Accept>();
    listeners.add(accept);
    subscribers.set(key, listeners);
    if (request.kind === "agent-session" && request.session === runningThread) {
      accept({ key, kind: "snapshot", value: encode(session) });
    }
    if (request.kind === "agent-lanes") {
      accept({
        key,
        kind: "snapshot",
        value: { default: initialModel, lanes: currentModels },
      });
    }
    if (request.kind === "agent-composer-commands") {
      accept({ key, kind: "snapshot", value: [] });
    }
    return () => {
      listeners.delete(accept);
    };
  });

  const emitModels = (next: Lane[]) => {
    currentModels = next;
    const key = readingKey({ kind: "agent-lanes" });
    for (const accept of subscribers.get(key) ?? []) {
      accept({ key, kind: "snapshot", value: { default: initialModel, lanes: next } });
    }
  };

  let rejectPendingSend: ((err: Error) => void) | undefined;
  door.mockImplementation(async (id: string) => {
    if (id === "agent-settings.get") {
      return {
        spec: { source: { tag: "fixture", commit: "fixture" }, general: [], drivers: [] },
        values: {
          inferenceGateway: gatewayUnreachable ? projectGatewayOrigin("https://bad.invalid") : "",
        },
        instances: [],
        providers: [
          {
            id: "codex",
            driver: "codex",
            label: "Codex",
            displayName: "Codex",
            mark: "codex",
            enabled: true,
            installed: true,
            status: "Ready",
            canSignIn: true,
            canSignOut: false,
            canInstall: false,
            canUpdate: false,
            values: {},
            environment: [],
            inference: {
              credential: "gateway-key",
              gateway: gatewayUnreachable ? "https://bad.invalid" : "https://aperture.firm.ts.net",
              pending: false,
            },
          },
        ],
      };
    }
    if (id === "agent-session.send") {
      return await new Promise((_resolve, reject) => {
        rejectPendingSend = reject;
      });
    }
    if (id === "agent-session.cancel") return { ok: true, value: { cancelled: true } };
    throw new Error(`unexpected ${id}`);
  });

  const handle = {
    value: { state: "ready" as const, value: CHAT_SEEDS.attach.readings },
    page: {
      read: () => ({ threadSearch: threadSearchDefault(), threadSort: "" as const }),
      query() {},
    },
  };
  const rootRoute = createRootRoute({
    validateSearch: (raw: Record<string, unknown>) => ({
      thread: typeof raw.thread === "string" ? raw.thread : undefined,
    }),
    component: () => (
      <PaneActionSlots>
        <ChatDrawing ctx={handle} />
      </PaneActionSlots>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: [`/?thread=${runningThread}`] }),
  });
  const registry = AtomRegistry.make();
  try {
    render(
      <RegistryContext.Provider value={registry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>,
    );

    // On a running thread, Stop is visible.
    const stopButton = await screen.findByRole("button", { name: "Stop" });
    expect(stopButton).toBeTruthy();

    // Now the last offered model disappears (e.g., unreachable gateway set in Settings).
    gatewayUnreachable = true;
    await act(async () => {
      emitModels(blocked);
    });

    // Existing running thread MUST keep its composer and Stop (no Pea setup frame replacing it).
    await waitFor(() => {
      expect(screen.queryByRole("group", { name: "Pea setup" })).toBeNull();
      expect(screen.getByRole("textbox", { name: "Message" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
      expect(screen.getByText(/gateway did not answer/i)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    });

    // Now switch to a fresh draft while a working engine exists, start a first send whose reply fails,
    // and drop models mid-flight: the composer MUST stay visible so the user can retry.
    gatewayUnreachable = false;
    await act(async () => {
      emitModels(offered);
    });
    await act(() => router.navigate({ to: "/", search: { thread: undefined } }));
    const draftBox = (await screen.findByRole("textbox", {
      name: "Message",
    })) as HTMLTextAreaElement;
    fireEvent.change(draftBox, { target: { value: "First send before drop" } });
    fireEvent.keyDown(draftBox, { key: "Enter" });
    await waitFor(() => expect(rejectPendingSend).toBeDefined());

    gatewayUnreachable = true;
    await act(async () => {
      emitModels(blocked);
    });
    // Still pending -> composer stays, setup frame does NOT replace it.
    expect(screen.queryByRole("group", { name: "Pea setup" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message" })).toBeTruthy();

    // Reply lost (send rejects) -> error/recoverable draft stays in composer, NOT hidden by setup frame.
    await act(async () => {
      rejectPendingSend?.(new Error("Connection lost"));
    });
    await waitFor(() => {
      expect(screen.queryByRole("group", { name: "Pea setup" })).toBeNull();
      expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe(
        "First send before drop",
      );
    });
  } finally {
    act(cleanup);
    registry.dispose();
    door.mockReset();
  }
});
