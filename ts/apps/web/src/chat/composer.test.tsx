// @vitest-environment jsdom
// The composer drawn alone over the real draft controller: a seeded draft, a session that may be
// running, and a catalog. Each test is one review finding (2026-11-29) held shut.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { DateTime } from "effect";
import { readingKey } from "@pe/agent-contracts";
import {
  AssetRef,
  SessionRef,
  type AgentModels,
  type ComposerCommands,
  type MessageDraft,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { peReadings } from "../host/resource-stream";
import { createComposer } from "#/workbench/composer-controller";
import { useComposer } from "#/workbench/use-composer";
import { CHAT_SEEDS } from "../design-system/chat-examples";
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
const instance = { instanceId: "instance-one", model: "first-model" };
const CATALOG: AgentModels = {
  defaultModel: instance,
  models: [{ ...instance, provider: "First", label: "First model", enabled: true }],
};

function mount({
  draft = { text: "", attachments: [], context: {} },
  busy = false,
  catalog = CATALOG,
  engine = [],
  providers = [],
}: {
  draft?: MessageDraft;
  busy?: boolean;
  catalog?: AgentModels;
  engine?: ComposerCommands;
  providers?: unknown[];
} = {}) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  vi.spyOn(peReadings, "subscribe").mockImplementation((request, accept) => {
    const at = readingKey(request);
    if (request.kind === "agent-models") accept({ key: at, kind: "snapshot", value: catalog });
    if (request.kind === "agent-composer-commands")
      accept({ key: at, kind: "snapshot", value: engine });
    return () => {};
  });
  door.mockImplementation(async (id: string) => {
    if (id === "agent-settings.get") return { providers };
    throw Error(`Unexpected door ${id}`);
  });
  const session: SessionView = {
    ref,
    title: "Thread",
    lineage: { root: ref },
    model: { provider: "fixture", ...instance },
    runs: busy ? [{ ref: run, phase: "running", startedAt: DateTime.makeUnsafe(0) }] : [],
    delivery: busy ? { busy: true, steerBlocked: false, run } : { busy: false },
    queueHeld: false,
    queue: [],
    items: [],
    children: [],
    background: [],
  };
  const agent = {
    send: vi.fn().mockResolvedValue({ ok: true, value: { session: ref } }),
    setModel: vi.fn().mockResolvedValue({ ok: true, value: instance }),
    cancel: vi.fn().mockResolvedValue({ ok: true, value: { stopped: [run] } }),
    editQueued: vi.fn().mockResolvedValue({ ok: true, value: null }),
    promoteQueued: vi.fn().mockResolvedValue({ ok: true, value: null }),
  };
  const stored = JSON.stringify({ normal: { ...draft, revision: "seed" } });
  const controller = createComposer({
    readSession: () => session,
    agent,
    assets: { stage: async () => ({ ok: true, value: AssetRef.make("staged") }) },
    storage: { getItem: () => stored, setItem() {} },
    onCreated() {},
  });
  const handle = { value: { state: "ready" as const, value: CHAT_SEEDS.attach.readings } };
  function Box() {
    return (
      <ComposerDrawing
        composer={useComposer(controller, key, false)}
        handle={handle}
        session={session}
        messages={[]}
        remote
        draft={false}
        openSession={() => {}}
      />
    );
  }
  const registry = AtomRegistry.make();
  render(
    <RegistryContext.Provider value={registry}>
      <Box />
    </RegistryContext.Provider>,
  );
  const message = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  return { agent, message, editor: () => controller.view(key, false).editor, registry };
}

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
