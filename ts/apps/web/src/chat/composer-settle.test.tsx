// @vitest-environment jsdom
import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { Activity, type ReactNode } from "react";
import { emptyChatState, type ChatState } from "@pe/agent-contracts/chat-state";
import { harnessEventSchema, workFingerprintSchema } from "@pe/agent-contracts";
import { composerTurn } from "../../../../tests/e2e/composer-turn";
import { ThreadComposer } from "./composer";
import { module, type ChatHandle } from "./route";
import { mountTypedRoute } from "../shell/typed-mount";

let chat: ChatState;
let refusal: string | undefined;
vi.mock("#/workbench/provider", () => ({
  useTranscript: (select: (state: ChatState) => unknown) => select(chat),
  useWorkbench: () => ({
    providers: { list: [{ id: "provider", readiness: { state: "ready" } }] },
    config: { origin: "http://localhost" },
    currentThreadId: "thread",
    threads: [],
    draft: { providerId: "provider" },
    operationError: refusal,
    cancel: vi.fn(),
    forkThread: vi.fn(),
    sendPrompt: vi.fn(),
  }),
}));
vi.mock("./owner-ports", () => ({ chatReading: () => ({ state: "absent" }) }));
afterEach(cleanup);

test("D26 the real composer goes from working to settled, or failed at its refusal line", async () => {
  const prompt = harnessEventSchema.parse({
    kind: "prompt",
    actor: { kind: "human", via: "local" },
    runActor: { kind: "pea", thread: "test-thread" },
    seq: 1,
    turnId: "turn",
    at: "2026-11-13T00:00:00Z",
    text: "Inspect Work",
  });
  chat = { ...emptyChatState(), providerId: "provider", events: [prompt] };
  refusal = undefined;
  // The composer control needs no model read; keep its real route fields and drawing context.
  const mount = mountTypedRoute(
    {
      ...module,
      spec: {
        ...module.spec,
        core: undefined,
        panes: { ...module.spec.panes, chat: { ...module.spec.panes.chat, read: undefined } },
      },
    },
    {
      admission: testAdmission,
      address: withTestHistory(),
      target: null,
      fixture: "send",
      work: { address: null, open: null },
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
  );
  const body = () => {
    let content: ReactNode = null;
    mount.draw<ChatHandle>("chat", (handle) => {
      content = <ThreadComposer handle={handle} pickers={null} />;
    });
    return content;
  };
  const observed = (): ReturnType<typeof composerTurn> =>
    window.eval(`(${composerTurn.toString()})()`);
  const screen = render(body());
  const retained = document.createElement("div");
  try {
    expect(screen.getByRole("button", { name: "stop" })).toBeTruthy();
    expect(observed().state).toBe("working");
    retained.style.display = "none";
    retained.append(screen.container.cloneNode(true));
    document.body.prepend(retained);
    chat = {
      ...chat,
      events: [
        ...chat.events,
        harnessEventSchema.parse({
          kind: "turn_end",
          seq: 2,
          turnId: "turn",
          at: "2026-11-13T00:00:01Z",
          stopReason: "end_turn",
        }),
      ],
    };
    screen.rerender(body());
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(observed().state).toBe("settled");
    refusal = "The provider refused the turn";
    screen.rerender(body());
    await waitFor(() => expect(observed()).toEqual({ state: "failed", detail: refusal }));
  } finally {
    retained.remove();
    mount.dispose();
  }
});

// DRIVER-J4-COLD-HANDOFF: on a cold load the dock's composer mounted seconds late and its
// arrival `autoFocus` took focus from the bar control the person held.
function arrivingComposer() {
  chat = { ...emptyChatState(), providerId: "provider" };
  refusal = undefined;
  const mount = mountTypedRoute(
    {
      ...module,
      spec: {
        ...module.spec,
        core: undefined,
        panes: { ...module.spec.panes, chat: { ...module.spec.panes.chat, read: undefined } },
      },
    },
    {
      admission: testAdmission,
      address: withTestHistory(),
      target: null,
      fixture: "send",
      work: { address: null, open: null },
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
  );
  return (mode: "visible" | "hidden" = "visible") => {
    let content: ReactNode = null;
    mount.draw<ChatHandle>("chat", (handle) => {
      content = <ThreadComposer handle={handle} pickers={null} autoFocus />;
    });
    return <Activity mode={mode}>{content}</Activity>;
  };
}
const settle = () => new Promise((done) => setTimeout(done, 50));

test("N1 arrival focus lands in an idle page, never over a control the person holds", async () => {
  const composer = arrivingComposer();
  const idle = render(composer());
  await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Message"));
  idle.unmount();
  const held = document.body.appendChild(document.createElement("button"));
  held.focus();
  render(composer());
  await settle();
  expect(document.activeElement).toBe(held);
  held.remove();
});

// DRIVER-J4-WARM-REOPEN-FOCUS: a folded Pea re-shows its composer when it reopens; that is not an
// arrival, so focus stays where the frame hands it.
test("N1 arrival is once per mount: a re-shown composer takes no focus", async () => {
  const composer = arrivingComposer();
  const view = render(composer());
  await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Message"));
  view.rerender(composer("hidden"));
  (document.activeElement as HTMLElement | null)?.blur();
  view.rerender(composer("visible"));
  await settle();
  expect(document.activeElement).toBe(document.body);
});
