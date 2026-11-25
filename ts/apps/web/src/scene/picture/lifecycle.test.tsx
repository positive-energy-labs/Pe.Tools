// @vitest-environment jsdom
import { fixtureDocumentKey } from "../../../../../packages/agent-contracts/tests/document-fixture.ts";
import * as Atom from "effect/reactivity/Atom";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { useWorkOwner, WorkContext } from "@pe/kit/lang/work";
import type { SubjectKey } from "@pe/kit/lang/attention";
import { TestAttention, eKey } from "#/test-attention";
import { makeAtomRegistry } from "#/shell/owner";
import { SceneMeshes } from "@pe/web-kernel/scene/types";
import { Picture, renderPicturePane } from "./picture";
import { type PictureContent } from "@pe/web-kernel/scene/picture/content";
import type { Scene3DProps } from "../scene3d";
import { ductsData as ductsGraph } from "@pe/duct-systems-web/route";
import { reduceLayout } from "../../../../../packages/kit/src/components/lang/layout-graph";
import { arrange } from "#/frame/arrange";
import type { LayoutNode } from "@pe/agent-contracts";

const io = vi.hoisted(
  (): {
    call: ReturnType<typeof vi.fn>;
    orbit: Scene3DProps["orbit"] | null;
    scene: Scene3DProps | null;
  } => ({
    call: vi.fn(),
    orbit: null,
    scene: null,
  }),
);
vi.mock("#/host/client", () => ({ callHostRpc: io.call }));
vi.mock("../artifact", () => ({ fetchSceneArtifact: async () => new ArrayBuffer(0) }));
vi.mock("../psc1", () => ({
  SCENE_FORMAT: "space-scene-v2",
  decodeScene: () => ({
    meshes: new SceneMeshes(
      new Float32Array(),
      { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
      [],
    ),
    metadata: {
      elements: [],
      evidence: { sources: [] },
      omittedElements: 0,
      unavailableElements: [],
      completeness: { complete: true },
    },
  }),
}));
// Capture, retention, status and ModelPicture are real; WebGL is the deterministic boundary.
vi.mock("../scene3d", () => ({
  Scene3D: (props: Scene3DProps) => {
    const { meshes, readout, orbit } = props;
    io.scene = props;
    io.orbit = orbit;
    return <div data-rendered={!!meshes}>{readout}</div>;
  },
}));

const observers = new Map<Element, ResizeObserverCallback>();
afterEach(() => {
  cleanup();
  observers.clear();
  io.call.mockReset();
  vi.unstubAllGlobals();
});
const selection = Atom.make<ReadonlySet<SubjectKey>>(new Set<SubjectKey>());
const content: PictureContent = {
  focus: { walked: [7311], near: [] },
  lines: [],
  name: () => "duct",
  kinds: {},
  colour: "mono",
  layerOptions: [],
  readout: { summary: "fan ready" },
};
function Owner({ children }: { children: React.ReactNode }) {
  const owner = useWorkOwner();
  return (
    <WorkContext value={owner.register}>
      <output>{owner.labels.join(" / ")}</output>
      {children}
    </WorkContext>
  );
}
function mount(
  revision: string,
  refreshing = false,
  viewport: import("@pe/web-kernel/scene/orbit").OrbitViewport | null = null,
  ownContent = content,
  full = false,
  selected = "",
) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(element: Element) {
        observers.set(element, this.callback);
      }
      disconnect() {}
    },
  );
  const registry = makeAtomRegistry();
  let sceneView: import("@pe/agent-contracts").SceneView = { preset: "all", section: null };
  const setPage = vi.fn();
  const tree = (refresh: boolean, native = true) => (
    <TestAttention registry={registry} ids={[7311]}>
      <Owner>
        <Picture
          selection={selection}
          source={{
            native: native ? fixtureDocumentKey("project:unsaved:picture-lifecycle") : null,
            doc: fixtureDocumentKey("project:unsaved:picture-lifecycle"),
            version: revision,
            label: "fan sheet",
            refreshing: refresh,
          }}
          page={{
            selected,
            issue: "",
            encoding: "none",
            viewport: viewport && { ...viewport, pivot: [...viewport.pivot] },
            sceneView,
            contextRadiusFt: 10,
            context: "glass",
            picture: "model",
            layers: full ? ownContent.layerOptions.map((l) => l.key) : ["meshes"],
          }}
          setPage={setPage}
          renderPane={full ? renderPicturePane : (body) => body}
          content={ownContent}
        />
      </Owner>
    </TestAttention>
  );
  const view = render(tree(refreshing));
  const resize = (width: number, height: number) =>
    act(() => {
      for (const [element, callback] of observers)
        callback(
          [{ target: element, contentRect: { width, height } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
    });
  return {
    ...view,
    setPage,
    resize,
    refresh: (value: boolean) => view.rerender(tree(value)),
    withhold: () => view.rerender(tree(true, false)),
    replaceSection: (section: import("@pe/agent-contracts").SceneSection | null) => {
      sceneView = { ...sceneView, section };
      view.rerender(tree(refreshing));
    },
  };
}

it("P3-C section editing shares the captured renderer and preserves orbit across axes and Escape", async () => {
  io.call.mockResolvedValue({ id: "cut-lifecycle" });
  const view = mount("cut-lifecycle");
  view.resize(640, 480);
  await waitFor(() => expect(io.scene?.meshes).toBeTruthy());
  const orbit = JSON.stringify(io.orbit!.read()),
    calls = io.call.mock.calls.length;
  fireEvent.click(view.getByRole("button", { name: "Edit bent section" }));
  expect(io.scene?.plane?.axis).toBe("top");
  fireEvent.click(view.getByRole("button", { name: "Return to orbit from Top" }));
  expect(io.scene?.plane).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Edit cut from Top" }));
  const panned = { kind: "plane" as const, scale: 24, tx: 100, ty: 200 };
  act(() => io.scene?.onPlane?.(panned, "gesture"));
  expect(io.scene?.plane?.viewport).toEqual(panned);
  expect(view.setPage).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Edit cut from North" }));
  expect(io.scene?.plane?.axis).toBe("north");
  fireEvent.keyDown(view.getByLabelText("North cut drawing"), { key: "Escape" });
  expect(io.scene?.plane).toBeNull();
  expect(JSON.stringify(io.orbit!.read())).toBe(orbit);
  expect(io.call).toHaveBeenCalledTimes(calls);
  const cuts = (await import("@pe/web-kernel/scene/cuts")).emptyCuts();
  cuts.top = {
    ...cuts.top,
    polyline: [
      [0, 0],
      [1, 0],
    ],
    closed: false,
  };
  view.replaceSection({ kind: "cuts", cuts });
  expect(io.scene?.clipVolume?.counts[0]).toBeGreaterThan(2);
  expect(io.call).toHaveBeenCalledTimes(calls);
});

it("refuses a saved hook against the scene and lets Clear remove it", async () => {
  io.call.mockResolvedValue({ id: "refused-hook" });
  const view = mount("refused-hook");
  view.resize(640, 480);
  await waitFor(() => expect(io.scene?.meshes).toBeTruthy());
  const meshes = io.scene?.meshes;
  const cuts = (await import("@pe/web-kernel/scene/cuts")).emptyCuts();
  cuts.top.polyline = [
    [0.2, 0.2],
    [0.8, 0.2],
    [0.8, 0.8],
    [0.5, 0.4],
  ];
  const refusal =
    "Section refused: The open end runs back across the cut. Clear or edit the cut; showing the unsectioned scene.";
  view.replaceSection({ kind: "cuts", cuts });
  expect(view.getByText(refusal)).toBeTruthy();
  expect(io.scene?.meshes).toBe(meshes);
  expect(io.scene?.clipVolume).toBeNull();

  view.setPage.mockImplementation((next) => view.replaceSection(next.sceneView.section));
  fireEvent.click(view.getByRole("button", { name: "Clear section" }));
  expect(view.setPage).toHaveBeenCalledWith(
    { sceneView: { preset: "all", section: null } },
    { history: "push" },
  );
  expect(view.queryByText(refusal)).toBeNull();
  expect(view.queryByRole("button", { name: "Clear section" })).toBeNull();
  expect(io.scene?.clipVolume).toBeNull();
});

it("arms capture on growth from 0×0, renders, and re-arms after collapse during a capture", async () => {
  const resolvers: ((value: { id: string }) => void)[] = [];
  io.call.mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));
  const view = mount("zero-to-visible");
  view.resize(0, 0);
  expect(io.call).not.toHaveBeenCalled();
  view.resize(640, 480);
  await act(async () => {});
  expect(io.call).toHaveBeenCalledTimes(1);
  view.resize(0, 0);
  await act(async () => {});
  expect(io.call.mock.calls[0]![2].signal.aborted).toBe(true);
  view.resize(640, 480);
  await act(async () => {});
  expect(io.call).toHaveBeenCalledTimes(2);
  await act(async () => resolvers[1]!({ id: "grown-picture" }));
  await waitFor(() =>
    expect(view.container.querySelector('[data-rendered="true"]')).not.toBeNull(),
  );
  expect(view.container.querySelector("output")!.textContent).toBe("");
  expect(view.container.querySelector("[data-picture]")!.getAttribute("aria-busy")).toBeNull();
});

it("clears capture words when capture settles, then refresh words when the reading settles", async () => {
  let resolve!: (value: { id: string }) => void;
  io.call.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const view = mount("status-settles", true);
  view.resize(640, 480);
  await act(async () => {});
  expect(view.container.querySelector("output")!.textContent).toContain("capturing meshes");
  await act(async () => resolve({ id: "settled-picture" }));
  await waitFor(() =>
    expect(view.container.querySelector('[data-rendered="true"]')).not.toBeNull(),
  );
  expect(view.container.querySelector("output")!.textContent).not.toContain("capturing meshes");
  expect(view.container.textContent).toContain("refreshing");
  view.refresh(false);
  expect(view.container.textContent).not.toContain("refreshing");
  expect(view.container.querySelector("output")!.textContent).toBe("");
  view.withhold();
  expect(view.container.textContent).toContain("showing fan sheet");
  expect(view.container.querySelector('[data-rendered="true"]')).not.toBeNull();
  expect(view.container.querySelector("output")!.textContent).toBe("");
  view.refresh(false);
  expect(view.container.textContent).not.toContain("refreshing");
  expect(view.container.textContent).not.toContain("showing fan sheet");
});

it("reserves the network picture's width at 1600px even with expanded side panes", () => {
  const layout = reduceLayout(arrange(ductsGraph.panes), () => true)!;
  const find = (
    node: LayoutNode,
    id: string,
  ): Extract<LayoutNode, { kind: "split" }> | undefined => {
    if (node.kind !== "split") return undefined;
    return node.id === id ? node : node.children.map((child) => find(child, id)).find(Boolean);
  };
  const sidebar = find(layout, "column:start")!;
  const drawing = find(layout, "column:end")!;
  const pictureWidth = (sidebarSize: number, rulingsSize: number) => {
    const remaining = 1600 - Math.min(sidebarSize, 1600 - 8 - (sidebar.minOtherSize ?? 0)) - 8;
    return remaining - Math.min(rulingsSize, remaining - 8 - (drawing.minOtherSize ?? 0)) - 8;
  };
  expect(pictureWidth(sidebar.size, drawing.size)).toBe(824);
  expect(
    pictureWidth(sidebar.maxSize ?? Infinity, drawing.maxSize ?? Infinity),
  ).toBeGreaterThanOrEqual(360);
  expect(drawing.minOtherSize).toBe(360);
  expect(drawing.minSize).toBe(260);
});

it("keeps an in-flight orbit through equal Page re-projections and commits its released pose", async () => {
  io.call.mockResolvedValue({ id: "orbit-rerender" });
  const pose: import("@pe/web-kernel/scene/orbit").OrbitViewport = {
    kind: "orbit",
    yaw: 225,
    elev: 32,
    zoom: 1,
    pivot: [0, 0, 0],
  };
  const view = mount("orbit-rerender", false, pose);
  view.resize(640, 480);
  await act(async () => {});
  const orbit = io.orbit!;
  const gesture = orbit.begin();
  const next = { ...pose, yaw: 170, elev: 17 };
  act(() => orbit.preview(gesture, next));
  view.refresh(true);
  expect(orbit.owns(gesture)).toBe(true);
  expect(orbit.read()).toEqual(next);
  act(() => orbit.end(gesture));
  view.refresh(false);
  expect(orbit.read()).toEqual(next);
});

it("hosts globe, layers, real selected-group facts and one context box through the kernel picture adapter", async () => {
  io.call.mockResolvedValue({ id: "furniture" });
  const own: PictureContent = {
    ...content,
    lines: [
      {
        key: eKey(7311),
        points: [
          [0, 0, 0],
          [1, 1, 1],
        ],
      },
    ],
    members: new Map([["run:r1", [eKey(7311)]]]),
    name: (key) => (key === "run:r1" ? "Run to grille" : "Duct 7311"),
    readout: { summary: "fan ready", facts: (key) => <span data-read-facts={key}>120 cfm</span> },
    layerOptions: [
      { key: "meshes", label: "meshes" },
      { key: "labels", label: "labels" },
    ],
  };
  const view = mount("furniture", false, null, own, true, "run:r1");
  view.resize(640, 480);
  await waitFor(() => expect(io.orbit?.read()).not.toBeNull());
  expect(view.container.querySelector("[data-orbit-mini-lines]")).not.toBeNull();
  expect(view.container.querySelector('[data-read-facts="run:r1"]')?.textContent).toBe("120 cfm");
  expect(view.container.querySelector('[data-picture-readout="selection"]')).not.toBeNull();
  expect(view.container.querySelector('[aria-label="keys"]')).toBeNull();
  expect(view.container.querySelectorAll('[aria-label="section and context"]')).toHaveLength(1);
  expect(view.container.querySelector('[aria-label="scene completeness"]')).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "meshes" }));
  expect(view.setPage).toHaveBeenLastCalledWith({ layers: ["labels"] }, { history: "push" });
  fireEvent.click(view.getByRole("button", { name: "off" }));
  expect(view.setPage).toHaveBeenLastCalledWith({ context: "off" }, { history: "push" });
  fireEvent.click(view.getByRole("button", { name: "Read detailed" }));
  await waitFor(() =>
    expect(io.call.mock.calls.some((call) => call[1]?.contextRepresentation === "meshes")).toBe(
      true,
    ),
  );
});

it("does not refit an uncommitted orbit when picture dimensions change", async () => {
  io.call.mockResolvedValue({ id: "resize-during-drag" });
  const view = mount("resize-during-drag");
  view.resize(640, 480);
  await act(async () => {});
  const orbit = io.orbit!;
  const gesture = orbit.begin();
  const next = { ...orbit.read()!, yaw: 140, zoom: 2 };
  act(() => orbit.preview(gesture, next));
  view.resize(320, 480);
  view.refresh(true);
  expect(orbit.owns(gesture)).toBe(true);
  expect(orbit.read()).toEqual(next);
});
