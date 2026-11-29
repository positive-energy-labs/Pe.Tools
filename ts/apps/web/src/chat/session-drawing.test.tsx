// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { DateTime, Schema } from "effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { readingKey, threadSearchDefault } from "@pe/agent-contracts";
import {
  AgentModels,
  ItemRef,
  QueuedRef,
  SessionItemUpdate,
  SessionRef,
  SessionRow,
  SessionView,
} from "@pe/agent-contracts/pea-session";
import { peReadings, type Readings } from "../host/resource-stream";
import { PaneActionSlots, usePaneActionSlot } from "#/shell/contributions";
import { ChatDrawing, ThreadsDrawing } from "./chat-drawing";
import { CHAT_SEEDS } from "../design-system/chat-examples";

const door = vi.hoisted(() => vi.fn());
vi.mock("#/host/pe-client", () => ({ peClient: { call: door } }));
vi.mock("#/machine/os-notices", () => ({ useThreadPresence() {} }));

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("T3 pane picks models, sends, edits the queue, and reopens the parent's draft", async () => {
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
  const queued = QueuedRef.make("queued");
  const original = { instanceId: "instance-one", model: "first-model" };
  const alternate = { instanceId: "instance-two", model: "other-model" };
  const models: AgentModels["models"] = [
    { ...original, provider: "First instance", label: "First model", enabled: true },
    {
      ...alternate,
      provider: "Other instance",
      label: "Other model",
      enabled: true,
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
    {
      instanceId: "instance-three",
      model: "disabled-model",
      provider: "Unavailable instance",
      label: "Disabled model",
      enabled: false,
    },
  ];
  const defaultModel = original;
  const children = [
    { ref: child, title: "Duct study", phase: "running", kind: "subagent" },
    { ref: SessionRef.make("sizing"), title: "Sizing", phase: "completed", kind: "delegated" },
  ] as const;
  const snapshotOf = (ref: SessionRef, extra?: Partial<SessionView>): SessionView => ({
    ref,
    title: "Project conversation",
    lineage: { root: parent },
    model: { provider: "fixture", ...original },
    runs: [],
    queue: [],
    items: [],
    children: [],
    background: [],
    delivery: { busy: false },
    queueHeld: false,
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
    if (request.kind === "agent-models")
      accept({ key, kind: "snapshot", value: { defaultModel, models } });
    if (request.kind === "agent-composer-commands")
      accept({
        key,
        kind: "snapshot",
        value:
          request.instanceId === alternate.instanceId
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
            id: alternate.instanceId,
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
    if (id === "agent-session.set-model" && body.session) {
      const { session, ...choice } = body;
      expect(session).toBe(parent);
      publish({ model: { provider: "fixture", ...choice } });
      return { ok: true, value: choice };
    }
    if (id === "agent-session.send" && body.mode === "auto") {
      publish({
        delivery: { busy: true, steerBlocked: false, run },
        runs: [{ ref: run, phase: "running" }],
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
    if (id === "agent-session.send" && body.mode === "queue") {
      publish({
        runs: [
          { ref: run, phase: "running" },
          { ref: { thread: parent, turn: queued }, phase: "queued" },
        ],
        queue: [{ id: queued, text: body.text, attachments: [], context: {} }],
      });
      return { ok: true, value: { session: parent, queued } };
    }
    if (id === "agent-session.edit-queued") {
      publish({ queue: [{ id: queued, text: body.text, attachments: [], context: {} }] });
      return { ok: true, value: null };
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
    // The layered picker opens on the engine; each engine is one row, named as the catalog names it.
    fireEvent.click(picker());
    expect(
      await screen.findByRole("option", { name: "First instance", selected: true }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "Unavailable instance" }));
    const disabledModel = await screen.findByRole("option", { name: /Disabled model/ });
    expect(disabledModel.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(disabledModel);
    expect(door.mock.calls.filter(([id]) => id !== "agent-settings.get")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Unavailable instance" }));
    fireEvent.click(await screen.findByRole("option", { name: "Other instance" }));
    fireEvent.click(await screen.findByRole("option", { name: /Other model/ }));
    expect(door).toHaveBeenCalledWith("agent-session.set-model", {
      body: { session: parent, ...alternate },
    });
    await waitFor(() => expect(picker().textContent).toContain("Other model"));
    // The thread's engine's lane, read-only in the picker's head.
    expect(await screen.findByText("firm key, via gw.firm.example")).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    const message = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(message, { target: { value: "Inspect the duct layout" } });
    fireEvent.keyDown(message, { key: "Enter" });
    expect(await screen.findByText("Working on the design")).toBeTruthy();
    expect(screen.getAllByRole("status").some((status) => status.textContent === "running")).toBe(
      true,
    );
    expect(screen.getByText("Review").nextElementSibling?.textContent).toBe("waiting");
    await waitFor(() => expect((message as HTMLTextAreaElement).value).toBe(""));

    fireEvent.change(message, { target: { value: "Second message" } });
    expect(screen.getByRole("button", { name: "Steer" })).toBeTruthy();
    fireEvent.keyDown(message, { key: "Enter", ctrlKey: true });
    fireEvent.keyUp(message, { key: "Control" });
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit queued message: Second message" }),
    );
    expect(screen.getAllByRole("status").some((status) => status.textContent === "running")).toBe(
      true,
    );
    await waitFor(() => expect((message as HTMLTextAreaElement).value).toBe("Second message"));
    fireEvent.change(message, { target: { value: "Revised queued message" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit queued message: Revised queued message" });
    await waitFor(() => expect((message as HTMLTextAreaElement).value).toBe(""));

    fireEvent.change(message, { target: { value: "Unsent parent draft" } });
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
    // One walk down the ladder: engine, model, reasoning, fast.
    fireEvent.click(picker());
    fireEvent.click(await screen.findByRole("option", { name: "Other instance" }));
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
      "agent-session.edit-queued",
      "agent-session.send",
    ]);
  } finally {
    act(cleanup);
    registry.dispose();
    door.mockReset();
  }
});
