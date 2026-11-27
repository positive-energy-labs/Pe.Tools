// @vitest-environment jsdom
/**
 * Under Pea's floor the threads and chat panes trade one rail. Picking a thread reveals the chat
 * pane through the frame's solve and pose,
 * never a store atom.
 */
import { threadSearchDefault } from "@pe/agent-contracts";
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { GraphLayoutView } from "../../../../packages/kit/src/components/lang/graph-layout";
import { useFrameSolve } from "#/frame/pose";
import { RouterContextProvider, createRouter, createMemoryHistory } from "@tanstack/react-router";
import { Route as rootRoute } from "../routes/__root";
import { module as chat } from "./route";
import { arrange } from "../frame/arrange";
const chatLayout = arrange(chat.spec.panes);
import { ThreadsDrawing } from "./chat-drawing";
import type { ChatHandle } from "./owner-ports";

vi.mock("../routes/__root", async () => {
  const { createRootRoute } = await import("@tanstack/react-router");
  return { Route: createRootRoute() };
});
vi.mock("#/navigation/surface-host", () => ({ useSurfaceHost: () => ({ surface: "web" }) }));
vi.mock("#/workbench/thread-work", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#/workbench/thread-work")>()),
  useThreadWorks: () => ({
    snapshot: null,
    of: new Map([
      [
        "office",
        {
          threadId: "office",
          documents: [{ id: "doc-a", name: "A.rvt", availability: "open" }],
          works: [],
        },
      ],
    ]),
  }),
}));
vi.mock("#/workbench/session-reading", async () => {
  const { DateTime } = await import("effect");
  return {
    useSessionRoster: () => ({
      reading: { state: "ready" },
      rows: [
        {
          ref: "office",
          root: "office",
          title: "Office model",
          kind: "thread",
          phase: "idle",
          updatedAt: DateTime.makeUnsafe(0),
          archived: false,
          pinned: false,
          shelf: "active",
          autoSettle: true,
        },
      ],
    }),
  };
});

const handle = {
  page: { read: () => ({ threadSearch: threadSearchDefault(), threadSort: "" }), query: () => {} },
  selection: { read: () => [], set: () => {} },
} as unknown as ChatHandle;

beforeEach(() => {
  // Pea's surface at 1400x900 with the tools open: 683px, under threads + Pea's 643px floor.
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 683, 800),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Pea() {
  const [key] = useState(() => crypto.randomUUID());
  const frame = useFrameSolve(chatLayout, key);
  return (
    <div ref={frame.host}>
      <GraphLayoutView
        layout={chatLayout}
        panes={{
          threads: { label: "threads", purpose: "Choose a conversation", verbs: [], draws: [] },
          chat: { label: "chat", purpose: "Read and compose", verbs: [], draws: [] },
        }}
        active={() => true}
        frame={frame}
        bodies={{
          threads: (pane) => pane(<ThreadsDrawing ctx={handle} />),
          chat: (pane) => pane(<input aria-label="draft" defaultValue="kept" />),
        }}
      />
    </div>
  );
}

async function mount() {
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <RouterContextProvider router={router}>
      <Pea />
    </RouterContextProvider>,
  );
  return router;
}

test("picking a thread while the chat pane is folded reveals the chat pane", async () => {
  const router = await mount();
  const draft = screen.getByRole("textbox", { name: "draft" });
  fireEvent.click(screen.getByRole("button", { name: "Expand threads" }));
  expect(draft.closest(".hidden"), "chat folds under the floor when threads opens").toBeTruthy();
  fireEvent.click(screen.getByRole("option", { name: /Office model/ }));
  await waitFor(() => expect(router.state.location.search.thread).toBe("office"));
  expect(draft.closest(".hidden"), "the picked thread's chat pane is shown").toBeNull();
});

test("a document-backed roster row displays its session title and document", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Expand threads" }));
  const row = screen.getByRole("option", { name: /Office model/ });
  expect(row.textContent).toContain("Office model");
  expect(row.textContent).toContain("A.rvt");
});
