// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { gate, pane, split, type LayoutNode, type PaneDecl } from "@pe/agent-contracts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  GraphLayoutView,
  graphTeaching,
  type GraphLayoutState,
  type PaneApi,
} from "../src/components/lang/graph-layout";
import type { PaneRailFrame } from "../src/components/lang/pane-resize";
import { SPLIT_FLOOR } from "../src/components/lang/layout-graph";
import { readTeaching } from "@pe/kit/lang/teach";
import { TeachPage } from "@pe/kit/lang/use-teach";

const panes = {
  plan: { label: "Plan", purpose: "See the room boundaries.", draws: [], verbs: [] },
  inbox: { label: "Review inbox", purpose: "Review proposed changes.", draws: [], verbs: [] },
  regions: { label: "Regions", purpose: "Choose a region.", draws: [], verbs: [] },
} satisfies Record<string, PaneDecl>;
const layout = split(
  "working",
  { axis: "h", sized: "start", size: 320 },
  pane("plan"),
  split(
    "review",
    // A declared zero floor: these tests step a seam under the pane to fold it.
    { axis: "v", sized: "start", size: 8, minSize: 0 },
    gate("review", pane("inbox")),
    pane("regions"),
  ),
);
const bodies = Object.fromEntries(
  Object.keys(panes).map((id) => [id, (pane: PaneApi) => pane(`${id} body`)]),
);

test("wire verbs teach their band and gated pane without claiming runtime availability", () => {
  const facts = graphTeaching({
    layout,
    panes: { ...panes, inbox: { ...panes.inbox, verbs: ["apply"] } },
    band: ["read"],
    verbs: {
      read: { entry: "test.read", label: "Read zones", effect: "Read", review: "none" },
      apply: { entry: "test.apply", label: "Apply zones", effect: "ModelWrite", review: "shown" },
    },
  });
  expect(facts.find((f) => f.id === "inbox")).toMatchObject({ label: "Review inbox" });
  expect(facts.filter((f) => f.kind === "views")).toMatchObject([
    {
      region: "situation",
      options: [{ key: "read", label: "Read zones", says: "Read; review none" }],
    },
    {
      region: "inbox",
      options: [{ key: "apply", label: "Apply zones", says: "ModelWrite; review shown" }],
    },
  ]);
  expect(JSON.stringify(facts)).not.toMatch(/"active"|"disabled"|"refusal"|"available"/);
});

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 900, 600),
  );
});
test("a wire split change reaches both reference rectangles and the rendered seam", () => {
  const changed = split(
    "changed",
    { axis: "h", sized: "start", size: 512 },
    pane("plan"),
    pane("regions"),
  );
  const facts = graphTeaching({ layout: changed, panes, verbs: {}, band: [] });
  expect(facts.find((f) => f.id === "plan")).toMatchObject({ rect: { width: 512 } });
  render(<GraphLayoutView layout={changed} panes={panes} active={() => true} bodies={bodies} />);
  expect(screen.getByRole("separator").getAttribute("aria-valuenow")).toBe("512");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(readTeaching()).toEqual([]);
});

test("the reduced three-pane tree teaches declared labels and purpose through the real renderer", () => {
  const view = render(
    <TeachPage value="/zones">
      <GraphLayoutView layout={layout} panes={panes} active={() => false} bodies={bodies} />
    </TeachPage>,
  );
  expect(view.container.querySelector('[data-pane-id="inbox"]')).toBeNull();
  expect(view.container.querySelectorAll("[data-layout-split]")).toHaveLength(1);
  expect(screen.getByRole("region", { name: "Plan" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "Regions" })).toBeTruthy();
  const inventory = readTeaching().filter((fact) => fact.kind === "region");
  expect(inventory).toHaveLength(2);
  expect(inventory).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        node: "plan",
        label: panes.plan.label,
        purpose: panes.plan.purpose,
        page: "/zones",
      }),
      expect.objectContaining({
        node: "regions",
        label: panes.regions.label,
        purpose: panes.regions.purpose,
        page: "/zones",
      }),
    ]),
  );
});

function Consumer({ controlled = false }: { controlled?: boolean }) {
  const [review, setReview] = useState(true);
  const [state, setState] = useState<GraphLayoutState>({});
  return (
    <>
      <button onClick={() => setReview((value) => !value)}>Toggle review</button>
      <GraphLayoutView
        layout={layout}
        panes={panes}
        active={() => review}
        bodies={bodies}
        state={controlled ? { panes: state, onChange: setState } : undefined}
      />
      <output data-state="">{JSON.stringify(state)}</output>
    </>
  );
}

test.each([false, true])(
  "fold state survives gate removal and return (controlled=%s)",
  (controlled) => {
    const view = render(<Consumer controlled={controlled} />);
    const seam = () =>
      screen
        .getAllByRole("separator")
        .find((node) => node.getAttribute("aria-orientation") === "horizontal")!;
    fireEvent.keyDown(seam(), { key: "ArrowUp" });
    expect(screen.getByRole("button", { name: "Expand Review inbox" })).toBeTruthy();
    fireEvent.click(screen.getByText("Toggle review"));
    expect(view.container.querySelector('[data-pane-id="inbox"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "Expand Review inbox" })).toBeNull();
    fireEvent.click(screen.getByText("Toggle review"));
    expect(screen.getByRole("button", { name: "Expand Review inbox" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Expand Review inbox" }));
    expect(screen.getByRole("region", { name: "Review inbox" })).toBeTruthy();
    if (controlled) {
      expect(JSON.parse(view.container.querySelector("[data-state]")!.textContent!)).toMatchObject({
        inbox: { folded: false },
      });
    }
  },
);

test.each([false, true])(
  "a chosen size returns after its split was removed (controlled=%s)",
  (controlled) => {
    const view = render(<Consumer controlled={controlled} />);
    const seam = () =>
      screen
        .getAllByRole("separator")
        .find((node) => node.getAttribute("aria-orientation") === "horizontal")!;
    fireEvent.keyDown(seam(), { key: "ArrowDown" });
    expect(seam().getAttribute("aria-valuenow")).toBe("24");
    fireEvent.click(screen.getByText("Toggle review"));
    expect(view.container.querySelector('[data-pane-id="inbox"]')).toBeNull();
    fireEvent.click(screen.getByText("Toggle review"));
    expect(seam().getAttribute("aria-valuenow")).toBe("24");
  },
);

test("a resize can expand a folded pane and commit its size in the same event", () => {
  const view = render(<Consumer controlled />);
  const seam = () =>
    screen
      .getAllByRole("separator")
      .find((node) => node.getAttribute("aria-orientation") === "horizontal")!;
  fireEvent.keyDown(seam(), { key: "ArrowUp" });
  expect(screen.getByRole("button", { name: "Expand Review inbox" })).toBeTruthy();
  fireEvent.keyDown(seam(), { key: "ArrowDown" });
  expect(screen.queryByRole("button", { name: "Expand Review inbox" })).toBeNull();
  expect(seam().getAttribute("aria-valuenow")).toBe("24");
  expect(JSON.parse(view.container.querySelector("[data-state]")!.textContent!)).toMatchObject({
    inbox: { folded: false, sizes: { '["review","inbox"]': 24 } },
  });
  fireEvent.click(screen.getByText("Toggle review"));
  fireEvent.click(screen.getByText("Toggle review"));
  expect(screen.getByRole("region", { name: "Review inbox" })).toBeTruthy();
  expect(seam().getAttribute("aria-valuenow")).toBe("24");
});

test.each(["start", "end"] as const)(
  "ordered n-ary splits reuse binary PaneSplit seams (%s)",
  (sized) => {
    const many = split(
      "many",
      { axis: "h", sized, size: 200 },
      pane("plan"),
      pane("inbox"),
      pane("regions"),
    );
    const view = render(
      <GraphLayoutView layout={many} panes={panes} active={() => true} bodies={bodies} />,
    );
    expect(
      [...view.container.querySelectorAll<HTMLElement>("[data-pane-id]")].map(
        (node) => node.dataset.paneId,
      ),
    ).toEqual(["plan", "inbox", "regions"]);
    expect(screen.getAllByRole("separator")).toHaveLength(2);
  },
);

test("an empty projection removes all regions and can mount again", () => {
  const conditional: LayoutNode = gate("show", layout);
  const view = render(
    <GraphLayoutView layout={conditional} panes={panes} active={() => true} bodies={bodies} />,
  );
  expect(view.container.querySelectorAll("[data-pane-id]")).toHaveLength(3);
  view.rerender(
    <GraphLayoutView layout={conditional} panes={panes} active={() => false} bodies={bodies} />,
  );
  expect(view.container.innerHTML).toBe("");
  expect(readTeaching()).toEqual([]);
  view.rerender(
    <GraphLayoutView layout={conditional} panes={panes} active={() => true} bodies={bodies} />,
  );
  expect(view.container.querySelectorAll("[data-pane-id]")).toHaveLength(3);
});

// ADR 0035 rule 5: layout is data. The declaration's `frame` knobs are deleted; a pane's furniture
// is what its body hands the frame (the kernel's `paneFrame` reading of the body kind). A legend is
// a picture's own furniture: the picture draws its own Pane (scene/picture, until slice 8).
test("graph layout passes the body's furniture and bounded resizing", () => {
  const declaration = split(
    "policy",
    {
      axis: "h",
      sized: "start",
      size: 350,
      minSize: 300,
      maxSize: 360,
      minOtherSize: 400,
    },
    pane("plan"),
    pane("regions"),
  );
  const view = render(
    <GraphLayoutView
      layout={declaration}
      panes={panes}
      active={() => true}
      bodies={{
        ...bodies,
        plan: (frame) =>
          frame("Plan body", {
            meta: "Plan metadata",
            legend: <span>Plan legend</span>,
            actions: <button>Layer action</button>,
            scroll: "clip",
            flush: true,
          }),
      }}
    />,
  );
  const seam = view.getByRole("separator");
  expect(seam.getAttribute("aria-valuemin")).toBe("300");
  expect(seam.getAttribute("aria-valuemax")).toBe("360");
  expect(seam.getAttribute("aria-valuenow")).toBe("350");
  fireEvent.keyDown(seam, { key: "ArrowRight" });
  expect(seam.getAttribute("aria-valuenow")).toBe("360");
  expect(view.container.querySelectorAll('[data-pane-id="plan"]')).toHaveLength(1);
  const body = view.container.querySelector('[data-pane-id="plan"] [data-slot="pane-body"]')!;
  expect(body.hasAttribute("data-scroll"), "a fill body's pane clips; it draws no Scroll").toBe(
    false,
  );
  expect(view.queryByText("Plan legend"), "the layout draws no picture legend").toBeNull();
  expect(view.getByText("Plan metadata")).toBeTruthy();
  expect(view.getByRole("button", { name: "Layer action" })).toBeTruthy();
});

test("the dock's explicit opposite floor permits narrowing a nested Pea layout", () => {
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(
    new DOMRect(0, 0, 1600, 600),
  );
  const view = render(
    <GraphLayoutView
      layout={split(
        "dock",
        {
          axis: "h",
          sized: "end",
          size: 1410,
          minSize: 420,
          minOtherSize: 140,
        },
        split(
          "pea",
          { axis: "h", sized: "start", size: 240, minSize: 240, minOtherSize: 651 },
          pane("plan"),
          pane("inbox"),
        ),
        pane("regions"),
      )}
      panes={panes}
      active={() => true}
      bodies={bodies}
    />,
  );
  const dock = view.container.querySelector<HTMLElement>(
    '[data-layout-split=\'["dock","regions"]\']',
  )!;
  const seam = dock.querySelector(':scope > div > [role="separator"]')!;
  expect(seam.getAttribute("aria-valuenow")).toBe("1410");
  expect(1600 - Number(seam.getAttribute("aria-valuenow"))).toBe(190);
  fireEvent.keyDown(seam, { key: "ArrowLeft" });
  expect(seam.getAttribute("aria-valuenow")).toBe("1426");
});

// The floor an undeclared split holds is the kit's, one per axis: a horizontal side keeps a reading
// width (and PaneSplit mirrors it to the other side), a vertical side keeps a few rows.
test("a split that declares no floor holds the kit floor on both sides", () => {
  const view = render(
    <GraphLayoutView
      layout={split(
        "row",
        { axis: "h", sized: "start", size: 320 },
        pane("plan"),
        split("column", { axis: "v", sized: "end", size: 200 }, pane("inbox"), pane("regions")),
      )}
      panes={panes}
      active={() => true}
      bodies={bodies}
    />,
  );
  const floors = (id: string) => {
    const node = [...view.container.querySelectorAll<HTMLElement>("[data-layout-split]")].find(
      (node) => JSON.parse(node.dataset.layoutSplit!)[0] === id,
    )!;
    return [Number(node.dataset.paneMinSize), Number(node.dataset.paneMinOtherSize)];
  };
  expect(floors("row")).toEqual([SPLIT_FLOOR.horizontal, SPLIT_FLOOR.horizontal]);
  expect(floors("column")).toEqual([SPLIT_FLOOR.vertical, SPLIT_FLOOR.vertical]);
});

// S7b: a frame supplies its own rail and grounds; nothing about them is the kit's to fix.
test("a frame's corner rail folds its own splits and its routes' splits into a head", () => {
  const frame = {
    solution: {
      splits: { working: { mode: "rail", sizes: [320] }, review: { mode: "fit", sizes: [8] } },
      folded: ["plan"],
    },
    dispatch: () => {},
  } as const;
  const kit = render(
    <GraphLayoutView
      layout={layout}
      panes={panes}
      active={() => true}
      bodies={bodies}
      frame={frame}
    />,
  );
  // The kit rail names the pane it reopens, so focus finds the pane by identity.
  expect(screen.getByRole("button", { name: "Expand Plan" }).dataset.expands).toBe("plan");
  kit.unmount();
  // A route's own graph inside a sheet, its first pane folded by the person.
  const route = split(
    "route",
    { axis: "h", sized: "start", size: 200 },
    pane("rulings"),
    pane("work"),
  );
  const routePanes = {
    rulings: { label: "Rulings", purpose: "Rulings.", draws: [], verbs: [] },
    work: { label: "Work", purpose: "Work.", draws: [], verbs: [] },
  } satisfies Record<string, PaneDecl>;
  const Route = () => (
    <GraphLayoutView
      layout={route}
      panes={routePanes}
      active={() => true}
      bodies={{ rulings: (pane) => pane("rulings body"), work: (pane) => pane("work body") }}
      state={{ panes: { rulings: { folded: true } }, onChange: () => {} }}
    />
  );
  const sheets = {
    plan: (pane: PaneApi) => pane("plan body", { ground: "sheet" }),
    inbox: (pane: PaneApi) => pane("inbox body", { ground: "sheet", head: false }),
    regions: (pane: PaneApi) => pane(<Route />, { ground: "sheet" }),
  };
  const corner = {
    place: "corner",
    render: ({ title, expands, expand }) => (
      <button aria-label={`Unfold ${title}`} data-expands={expands} onClick={expand} />
    ),
  } satisfies PaneRailFrame;
  const view = render(
    <GraphLayoutView
      layout={layout}
      panes={panes}
      active={() => true}
      bodies={sheets}
      frame={{ ...frame, rail: corner, ground: "desk" }}
    />,
  );
  // No rail strip: every fold is a corner.
  expect(
    view.container.querySelector('[data-slot="pane-rail"]:not([data-pane-rail-place="corner"])'),
  ).toBeNull();
  const working = view.container.querySelector<HTMLElement>('[data-slot="pane-split"]')!;
  expect(working.dataset.surface).toBe("desk");
  // A corner fold takes no strip and no gutter.
  expect(working.style.gridTemplateColumns).toMatch(/^0px 0px /);
  // Every frame-owned split (outside any pane: working and review) draws the frame's ground and
  // recedes no side; only the route's graph, inside a pane, keeps the kit's.
  const frameSplits = [
    ...view.container.querySelectorAll<HTMLElement>('[data-slot="pane-split"]'),
  ].filter((node) => !node.closest('[data-slot="pane"]'));
  expect(frameSplits).toHaveLength(2);
  for (const node of frameSplits) {
    expect(node.dataset.surface).toBe("desk");
    expect(node.querySelectorAll(':scope > [data-pane-side][data-surface="support"]')).toHaveLength(
      0,
    );
  }
  // The corner sits in the head of the first pane open on that edge, even a headless one, and
  // that pane keeps its name without drawing its title.
  const inbox = view.container.querySelector<HTMLElement>('[data-pane-id="inbox"]')!;
  expect(inbox.dataset.surface).toBe("sheet");
  expect(inbox.getAttribute("aria-label")).toBe("Review inbox");
  expect(inbox.querySelector('[data-slot="pane-title"]')).toBeNull();
  expect(inbox.querySelector('[data-slot="pane-header"] [aria-label="Unfold Plan"]')).toBeTruthy();
  // A route's split folds to a corner too, in its own open pane's head, never the sheet's.
  const work = view.container.querySelector<HTMLElement>('[data-pane-id="work"]')!;
  expect(
    work.querySelector('[data-slot="pane-header"] [aria-label="Unfold Rulings"]'),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Expand Rulings" })).toBeNull();
  expect(screen.getAllByRole("button", { name: /^Unfold / })).toHaveLength(2);
});

// S7b J4 (protoui frames-h4): a corner owed to a folded side moved with it and vanished, and a
// corner press counted as reaching the pane it sits in, so a frame solve kept that pane open.
test("corners go to the pane still open, and a corner press reaches no pane", () => {
  const dispatch = vi.fn();
  const frame = {
    solution: {
      splits: { working: { mode: "rail", sizes: [320] }, review: { mode: "rail", sizes: [8] } },
      folded: ["plan", "inbox"],
    },
    dispatch,
    rail: {
      place: "corner",
      render: ({ title, expands, expand }) => (
        <button aria-label={`Unfold ${title}`} data-expands={expands} onClick={expand} />
      ),
    } satisfies PaneRailFrame,
  } as const;
  const view = render(
    <GraphLayoutView
      layout={layout}
      panes={panes}
      active={() => true}
      bodies={bodies}
      frame={frame}
    />,
  );
  const regions = view.container.querySelector<HTMLElement>('[data-pane-id="regions"]')!;
  const head = regions.querySelector('[data-slot="pane-header"]')!;
  expect(head.querySelector('[aria-label="Unfold Plan"]')).toBeTruthy();
  expect(head.querySelector('[aria-label="Unfold Review inbox"]')).toBeTruthy();
  const corner = screen.getByRole("button", { name: "Unfold Plan" });
  fireEvent.pointerDown(corner);
  fireEvent.focus(corner);
  fireEvent.click(corner);
  expect(dispatch.mock.calls.map(([act]) => act)).toEqual([{ kind: "expand", leaf: "plan" }]);
});
