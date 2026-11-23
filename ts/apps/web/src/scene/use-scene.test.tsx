// @vitest-environment jsdom
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { Activity, StrictMode, useRef, useState, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { sceneRequest } from "./host";
import { useScene, useSceneArtifact } from "./use-scene";
import { RouteVisibility, VisibleRouteResource } from "@pe/web-kernel/route/activity";

vi.mock("#/host/client", () => ({
  callHostRpc: async () => ({ id: "partial-context" }),
}));
const io = vi.hoisted(() => ({
  fetch: vi.fn<(id: string, signal?: AbortSignal) => Promise<ArrayBuffer>>(),
  decode: vi.fn(),
}));
io.fetch.mockImplementation(async () => new ArrayBuffer(0));
vi.mock("./artifact", () => ({ fetchSceneArtifact: io.fetch }));
// Hook wiring only: PSC1 decoding has its own binary tests; no native capture or browser layout.
vi.mock("./psc1", () => ({
  SCENE_FORMAT: "space-scene-v2",
  decodeScene: io.decode.mockImplementation(() => ({
    meshes: { instances: [], positions: new Float32Array(0) },
    metadata: {
      elements: [],
      evidence: { sources: [] },
      omittedElements: 11636,
      unavailableElements: [{ elementId: 42 }],
      completeness: {
        complete: true,
        deferredCandidates: 0,
        acquisitionLimitedElements: 0,
        limitReason: null,
      },
    },
  })),
}));

afterEach(cleanup);

function deferred() {
  let resolve!: (data: ArrayBuffer) => void;
  const promise = new Promise<ArrayBuffer>((done) => (resolve = done));
  return { promise, resolve };
}

it("forwards capture completeness with the decoded meshes and clears it for an idle request", async () => {
  io.decode.mockReturnValueOnce({
    meshes: { instances: [], positions: new Float32Array(0) },
    metadata: {
      elements: [],
      evidence: { sources: [] },
      omittedElements: 11636,
      unavailableElements: [{ elementId: 42 }],
      completeness: {
        complete: false,
        deferredCandidates: 12,
        acquisitionLimitedElements: 2,
        limitReason: "memory-growth",
      },
    },
  });
  const request = sceneRequest([71], false, 15, "link-boxes");
  const view = renderHook(
    ({ active }) =>
      useScene(active ? request : null, fixtureDocumentKey("project:unsaved:scene"), 0),
    { initialProps: { active: true } },
  );
  expect(view.result.current).toMatchObject({
    pending: true,
    omittedElements: 0,
    unavailableElements: 0,
    completeness: null,
  });
  await waitFor(() => expect(view.result.current.pending).toBe(false));
  expect(view.result.current).toMatchObject({
    meshes: { instances: [] },
    omittedElements: 11636,
    unavailableElements: 1,
    completeness: {
      complete: false,
      deferredCandidates: 12,
      acquisitionLimitedElements: 2,
      limitReason: "memory-growth",
    },
  });
  view.rerender({ active: false });
  expect(view.result.current).toMatchObject({
    meshes: null,
    omittedElements: 0,
    unavailableElements: 0,
    completeness: null,
  });
  view.unmount();
});

it("shares a download and decoded identity, and one consumer cannot abort another", async () => {
  const pending = deferred();
  let signal: AbortSignal | undefined;
  io.fetch.mockImplementationOnce((_, s) => {
    signal = s;
    return pending.promise;
  });
  const before = io.fetch.mock.calls.length;
  const first = renderHook(() => useSceneArtifact("shared-active"));
  const second = renderHook(() => useSceneArtifact("shared-active"));
  expect(io.fetch.mock.calls.length - before).toBe(1);
  first.unmount();
  await act(async () => {});
  expect(signal?.aborted).toBe(false);
  await act(async () => pending.resolve(new ArrayBuffer(0)));
  expect(second.result.current.pending).toBe(false);
  // Evict the settled scene from the bounded LRU while its second consumer still owns it.
  for (const id of Array.from({ length: 32 }, (_, n) => `evict-${n}`)) {
    const filler = renderHook(() => useSceneArtifact(id));
    await waitFor(() => expect(filler.result.current.pending).toBe(false));
    filler.unmount();
  }
  const count = io.fetch.mock.calls.length;
  const third = renderHook(() => useSceneArtifact("shared-active"));
  await waitFor(() => expect(third.result.current.pending).toBe(false));
  expect(io.fetch.mock.calls.length).toBe(count);
  expect(third.result.current.meshes).toBe(second.result.current.meshes);
});

it("aborts the final consumer and never decodes, caches, or publishes a late response", async () => {
  const pending = deferred();
  let signal: AbortSignal | undefined;
  io.fetch.mockImplementationOnce((_, s) => {
    signal = s;
    return pending.promise;
  });
  const view = renderHook(({ id }) => useSceneArtifact(id), {
    initialProps: { id: "abandoned" as string | null },
  });
  view.rerender({ id: null });
  await act(async () => {});
  expect(signal?.aborted).toBe(true);
  const decodes = io.decode.mock.calls.length;
  await act(async () => pending.resolve(new ArrayBuffer(0)));
  expect(io.decode.mock.calls.length).toBe(decodes);
  expect(view.result.current).toEqual({
    meshes: null,
    metadata: null,
    error: null,
    pending: false,
  });
  const requests = io.fetch.mock.calls.length;
  view.rerender({ id: "abandoned" });
  await waitFor(() => expect(view.result.current.pending).toBe(false));
  expect(io.fetch.mock.calls.length).toBe(requests + 1);
});

it("StrictMode reconnects share the pending request instead of aborting and downloading again", async () => {
  const pending = deferred();
  io.fetch.mockImplementationOnce(() => pending.promise);
  const requests = io.fetch.mock.calls.length;
  const view = renderHook(() => useSceneArtifact("strict-shared"), {
    wrapper: ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>,
  });
  expect(io.fetch.mock.calls.length).toBe(requests + 1);
  await act(async () => pending.resolve(new ArrayBuffer(0)));
  expect(view.result.current.pending).toBe(false);
});

it("hidden Activity drops the picture owner, retains UI state, and returns from the shared cache", async () => {
  const mounts: object[] = [];
  const geometries: unknown[] = [];
  function Picture() {
    const owner = useRef<object | null>(null);
    if (!owner.current) mounts.push((owner.current = {}));
    const read = useSceneArtifact("activity-owned");
    if (read.meshes && geometries.at(-1) !== read.meshes) geometries.push(read.meshes);
    return <span data-testid="picture">{read.pending ? "loading" : "ready"}</span>;
  }
  function Route() {
    const [draft, setDraft] = useState("");
    return (
      <>
        <input
          aria-label="retained draft"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <VisibleRouteResource>
          <Picture />
        </VisibleRouteResource>
      </>
    );
  }
  function App({ visible }: { visible: boolean }) {
    return (
      <RouteVisibility.Provider value={visible}>
        <Activity mode={visible ? "visible" : "hidden"}>
          <Route />
        </Activity>
      </RouteVisibility.Provider>
    );
  }
  const requests = io.fetch.mock.calls.length;
  const view = render(<App visible />);
  await waitFor(() => expect(view.getByTestId("picture").textContent).toBe("ready"));
  fireEvent.change(view.getByLabelText("retained draft"), { target: { value: "kept" } });
  expect(mounts).toHaveLength(1);
  view.rerender(<App visible={false} />);
  await waitFor(() => expect(view.queryByTestId("picture")).toBeNull());
  view.rerender(<App visible />);
  await waitFor(() => expect(view.getByTestId("picture").textContent).toBe("ready"));
  expect((view.getByLabelText("retained draft") as HTMLInputElement).value).toBe("kept");
  expect(mounts).toHaveLength(2);
  expect(geometries).toHaveLength(1);
  expect(io.fetch.mock.calls.length).toBe(requests + 1);
});
