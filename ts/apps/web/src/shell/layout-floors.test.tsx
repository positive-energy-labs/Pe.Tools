// @vitest-environment jsdom
import { arrange } from "../frame/arrange";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { reduceLayout } from "@pe/kit/lang/layout-graph";
import { solveFrame } from "../frame/solve";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  GraphLayoutView,
  type PaneApi,
} from "../../../../packages/kit/src/components/lang/graph-layout";
import { ductsData } from "@pe/duct-systems-web/route";
import { fansData } from "@pe/fans-web/route";
const ductsGraph = ductsData;
const layoutPanes = (panes: Readonly<Record<string, { label: string; purpose: string }>>) =>
  Object.fromEntries(
    Object.entries(panes).map(([id, { label, purpose }]) => [
      id,
      { label, purpose, draws: [], verbs: [] },
    ]),
  );
import { module as opsModule } from "../ops/route";
const opsGraph = opsModule.data;
import { PaneSplit } from "../../../../packages/kit/src/components/lang/pane-resize";

beforeEach(() => {
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const style = computed(element, pseudo);
    const get = style.getPropertyValue.bind(style);
    vi.spyOn(style, "getPropertyValue").mockImplementation((name) =>
      name === "--gutter" ? "8px" : get(name),
    );
    return style;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

for (const width of [720, 1280, 1920]) {
  for (const stage of ["network", "sheet"] as const) {
    test(`ducts ${stage} at ${width}px keeps subject floors or named rails`, () => {
      document.documentElement.style.setProperty("--gutter", "8px");
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, width, 900),
      );
      const ductsGraph = stage === "network" ? ductsData : fansData;
      const bodies = Object.fromEntries(
        Object.keys(ductsGraph.panes).map((id) => [id, (frame: PaneApi) => frame(id)]),
      );
      const { container } = render(
        <GraphLayoutView
          layout={arrange(ductsGraph.panes)}
          panes={layoutPanes(ductsGraph.panes)}
          active={(key) => key === stage || key === "system"}
          bodies={bodies}
        />,
      );
      const split = [...container.querySelectorAll<HTMLElement>("[data-layout-split]")].find((el) =>
        el.dataset.layoutSplit?.startsWith('["column:start",'),
      )!;
      expect(split).toBeTruthy();
      expect(split.dataset.paneStacked).toBeUndefined();
      const size = Number.parseFloat(split.style.getPropertyValue("--pane-size"));
      expect(size).toBeGreaterThanOrEqual(280);
      expect(width - 8 - size).toBeGreaterThanOrEqual(360);
    });
  }
  test(`ops retains its panes at ${width}px`, () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, width, 900),
    );
    const bodies = Object.fromEntries(
      Object.keys(opsGraph.panes).map((id) => [id, (frame: PaneApi) => frame(id)]),
    );
    const { container } = render(
      <GraphLayoutView
        layout={arrange(opsGraph.panes)}
        panes={layoutPanes(opsGraph.panes)}
        active={() => true}
        bodies={bodies}
      />,
    );
    for (const id of Object.keys(opsGraph.panes))
      expect(container.querySelector(`[data-pane-id="${id}"]`)).toBeTruthy();
  });
}

test("persisted widths fit around the network drawing floors", () => {
  document.documentElement.style.setProperty("--gutter", "8px");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 720, 900),
  );
  const bodies = Object.fromEntries(
    Object.keys(ductsGraph.panes).map((id) => [id, (frame: PaneApi) => frame(id)]),
  );
  const { container } = render(
    <GraphLayoutView
      layout={arrange(ductsGraph.panes)}
      panes={layoutPanes(ductsGraph.panes)}
      active={(key) => key === "network" || key === "system"}
      bodies={bodies}
      state={{
        panes: { "e-inbox": { sizes: { '["column:end","e-inbox"]': 900 } } },
        onChange: () => {},
      }}
    />,
  );
  const drawing = [...container.querySelectorAll<HTMLElement>("[data-layout-split]")].find(
    (el) => el.dataset.layoutSplit === '["column:end","e-inbox"]',
  )!;
  const size = Number.parseFloat(drawing.style.getPropertyValue("--pane-size"));
  expect(size).toBeGreaterThanOrEqual(260);
  expect(720 - 8 - size).toBeGreaterThanOrEqual(360);
});

test("folding a leaf does not fold its containing support branch", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 1920, 1080),
  );
  const { container } = render(
    <GraphLayoutView
      layout={arrange(ductsGraph.panes)}
      panes={layoutPanes(ductsGraph.panes)}
      active={(key) => key === "network" || key === "system"}
      bodies={Object.fromEntries(
        Object.keys(ductsGraph.panes).map((id) => [id, (frame: PaneApi) => frame(id)]),
      )}
      state={{ panes: { "e-systems": { folded: true } }, onChange: () => {} }}
    />,
  );
  const sidebar = [...container.querySelectorAll<HTMLElement>("[data-layout-split]")].find(
    (node) => node.dataset.layoutSplit === '["column:start","e-systems"]',
  )!;
  expect(sidebar.dataset.paneFolded).toBeUndefined();
});

test("the Systems fold addresses the declared column stack in the frame solver", () => {
  const layout = arrange(ductsGraph.panes);
  const active = () => true;
  const tree = reduceLayout(layout, active);
  const dispatch = vi.fn();
  const body = (pane: PaneApi) => pane(null);
  const view = (folded: string[]) => (
    <GraphLayoutView
      layout={layout}
      active={active}
      panes={layoutPanes(ductsGraph.panes)}
      bodies={Object.fromEntries(Object.keys(ductsGraph.panes).map((id) => [id, body]))}
      frame={{
        dispatch,
        solution: solveFrame({
          tree,
          measured: {
            viewport: { width: 1040, height: 800 },
            caption: null,
            minimums: {},
            rail: 32,
            gutter: 8,
          },
          pose: { sizes: {}, folded },
          history: { focused: null, expanded: null },
        }),
      }}
    />
  );
  const mounted = render(view([]));
  fireEvent.click(screen.getByRole("button", { name: "Fold Systems" }));
  expect(dispatch).toHaveBeenCalledWith({ kind: "fold", leaf: "rows:e-systems" });
  mounted.rerender(view(["rows:e-systems"]));
  expect(screen.getByRole("button", { name: "Expand Systems" })).toBeTruthy();
});

for (const width of [900, 1280]) {
  test(`outer split lets nested Rulings yield through vertical wrappers at ${width}px`, () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, width, 900),
    );
    const changed = vi.fn();
    const { container } = render(
      <PaneSplit
        id="outer"
        axis="horizontal"
        start="chat"
        resize={{ target: "end", defaultSize: 420, size: 1, minSize: 280, minOtherSize: 280 }}
        end={
          <div>
            <PaneSplit
              axis="vertical"
              start="header"
              end={
                <PaneSplit
                  axis="horizontal"
                  start="Picture"
                  end="Rulings"
                  resize={{
                    target: "end",
                    defaultSize: 340,
                    minSize: 260,
                    minOtherSize: 360,
                    collapse: {
                      collapsed: null,
                      onCollapsedChange: changed,
                      end: { title: "Rulings" },
                    },
                  }}
                />
              }
            />
          </div>
        }
      />,
    );
    const outer = container.querySelector<HTMLElement>('[data-layout-split="outer"]')!;
    // Compact: Picture's 360 beside the folded Rulings lip (24) and its seam (8).
    expect(outer.style.getPropertyValue("--pane-size")).toBe(width < 916 ? "392px" : "628px");
    expect(outer.dataset.paneStacked).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
    // A side with no rail cannot fold, so no seam offers it: only Rulings' glyph is drawn.
    expect(
      [...container.querySelectorAll('[data-slot="pane-aside"]')].map((b) =>
        b.getAttribute("aria-label"),
      ),
    ).toEqual(["Fold Rulings"]);
  });
}

for (const size of [0, 10000]) {
  test(`an open split with unspecified floors cannot persist a zero track from ${size}`, () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 900, 900),
    );
    const { container } = render(
      <PaneSplit
        axis="horizontal"
        start="Subject"
        end="Support"
        resize={{ target: "end", defaultSize: 300, size, minSize: 0 }}
      />,
    );
    const rendered = Number.parseFloat(
      container
        .querySelector<HTMLElement>('[data-slot="pane-split"]')!
        .style.getPropertyValue("--pane-size"),
    );
    expect(rendered).toBeGreaterThan(0);
    expect(900 - 8 - rendered).toBeGreaterThan(0);
  });
}
