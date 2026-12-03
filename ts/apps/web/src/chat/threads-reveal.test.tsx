// @vitest-environment jsdom
/**
 * Under Pea's floor the threads and chat panes trade one rail. Picking a thread reveals the chat
 * pane through the frame's solve and pose,
 * never a store atom.
 */
import { threadSearchDefault } from "@pe/agent-contracts";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Visit } from "#/route/address-transport";
import type { Resumed } from "#/workbench/thread-work";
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
const work = vi.hoisted(() => ({
  resume: vi.fn(),
  open: vi.fn<(visit: Visit) => void>(),
  offered: false,
}));
vi.mock("#/shell/kernel-root", () => ({
  useShellNavigation: () => (work.offered ? { work: work.open } : null),
}));

vi.mock("../routes/__root", async () => {
  const { createRootRoute } = await import("@tanstack/react-router");
  return { Route: createRootRoute() };
});
vi.mock("#/navigation/surface-host", () => ({ useSurfaceHost: () => ({ surface: "web" }) }));
vi.mock("#/workbench/thread-work", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#/workbench/thread-work")>()),
  resumeWork: work.resume,
  useThreadWorks: () => ({
    snapshot: null,
    of: new Map([
      [
        "office",
        {
          threadId: "office",
          documents: [{ id: "doc-a", name: "A.rvt", availability: "open" }],
          works: work.offered
            ? [{ id: "work-a", route: "families", intent: "Review symbols", unfinished: 1 }]
            : [],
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
  // A narrow Pea: 480px holds the chat's floor but not Threads beside it.
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 480, 800),
  );
});
afterEach(() => {
  cleanup();
  work.offered = false;
  work.resume.mockReset();
  work.open.mockReset();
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

async function mount(initialEntries = ["/"]) {
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries }),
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

test("Back retires a sidebar Work press waiting for resume", async () => {
  work.offered = true;
  const held = Promise.withResolvers<Resumed>();
  const answer: Resumed = { key: null, url: "/families", reason: null };
  work.resume.mockReturnValueOnce(held.promise).mockResolvedValue(answer);
  const router = await mount(["/?thread=U", "/?thread=T"]);
  fireEvent.click(screen.getByRole("button", { name: "Expand threads" }));
  fireEvent.click(screen.getByRole("button", { name: "Open Review symbols" }));
  expect(work.resume).toHaveBeenCalledExactlyOnceWith("work-a");
  await act(() => router.history.back());
  await waitFor(() => expect(router.history.location.href).toBe("/?thread=U"));
  await act(async () => held.resolve(answer));
  expect(work.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open Review symbols" }));
  await waitFor(() => expect(work.open).toHaveBeenCalledTimes(1));
  const visit = work.open.mock.calls[0]![0];
  expect(visit.current()).toBe(true);
});
