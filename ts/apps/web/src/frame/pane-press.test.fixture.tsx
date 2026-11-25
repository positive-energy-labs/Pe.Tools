import "../styles.css";
import { createRoot } from "react-dom/client";
import { Button } from "@pe/kit/lang/button";
import { GraphLayoutView, type PaneApi } from "@pe/kit";
import { PaneFloorBoundary } from "@pe/kit/lang/pane-resize";
import { Composer, ComposerFrame } from "../components/lang/conversation";
import { pane, split } from "@pe/agent-contracts";
import { solveFrame } from "./solve";

const body = (render: PaneApi) => render(<span>Sheet contents</span>);
const layout = split(
  "sheets",
  { axis: "h", sized: "start", size: 240, minSize: 230, minOtherSize: 230 },
  pane("left"),
  pane("right"),
);
const panes = {
  left: { label: "Left", purpose: "Left sheet", draws: [], verbs: [] },
  right: { label: "Right", purpose: "Right sheet", draws: [], verbs: [] },
};
const noop = () => {};
const dock = split(
  "dock",
  { axis: "h", sized: "start", size: 356, minSize: 356, minOtherSize: 420 },
  pane("left"),
  pane("right"),
);
const dockRead = solveFrame({
  tree: dock,
  measured: {
    viewport: { width: 248, height: 320 },
    caption: null,
    minimums: {},
    gutter: 8,
    rail: 32,
  },
  pose: { folded: ["right"], sizes: {} },
  history: { focused: "left", expanded: "left" },
});
const composer = (render: PaneApi) =>
  render(
    <ComposerFrame>
      <Composer
        aria-label="Draft"
        pickers={<span className="whitespace-nowrap">Provider · Model · Effort</span>}
        attach={
          <Button label="Attach" onClick={noop}>
            +
          </Button>
        }
        send={
          <Button label="Send" onClick={noop}>
            Send
          </Button>
        }
        onSend={noop}
      />
    </ComposerFrame>,
    { head: false, flush: true },
  );

const routeDock = split(
  "route-dock",
  // The fixture gives Tools a smaller floor so the open gutter can be exercised at 526px.
  {
    axis: "h",
    sized: "end",
    size: 380,
    minSize: 356,
    minOtherSize: 140,
    rails: { start: { title: "Tools" }, end: { title: "Pea" } },
  },
  pane("tools"),
  pane("pea"),
);
const chat = split(
  "column:start",
  { axis: "h", sized: "start", size: 300, minSize: 240, minOtherSize: 643 },
  pane("threads"),
  pane("chat"),
);
const labelled = (label: string) => ({ label, purpose: label, draws: [], verbs: [] });

function DockFixture({ toolsFolded }: { toolsFolded: boolean }) {
  const solution = solveFrame({
    tree: routeDock,
    measured: {
      viewport: { width: innerWidth, height: innerHeight },
      caption: null,
      minimums: {},
      gutter: 8,
      rail: 32,
    },
    pose: { folded: toolsFolded ? ["tools"] : [], sizes: {} },
    history: { focused: "pea", expanded: null },
  });
  return (
    <main data-surface="desk" className="flex h-dvh flex-col">
      <GraphLayoutView
        layout={routeDock}
        panes={{ tools: labelled("Tools"), pea: labelled("Pea") }}
        active={() => true}
        frame={{
          solution,
          dispatch: noop,
          ground: "desk",
          openEars: false,
          resizeReveal: "interaction",
        }}
        bodies={{
          tools: (render) => render(<span>Sheet contents</span>, { ground: "sheet" }),
          pea: (render) =>
            render(
              <PaneFloorBoundary>
                <GraphLayoutView
                  layout={chat}
                  panes={{ threads: labelled("Threads"), chat: labelled("Chat") }}
                  active={() => true}
                  bodies={{ threads: body, chat: composer }}
                  state={{ panes: { threads: { folded: true } }, onChange: noop }}
                />
              </PaneFloorBoundary>,
              { head: false, ground: "sheet", flush: true },
            ),
        }}
      />
    </main>
  );
}

const dockMode = new URLSearchParams(location.search).get("dock");
createRoot(document.getElementById("root")!).render(
  dockMode ? (
    <DockFixture toolsFolded={dockMode === "folded"} />
  ) : (
    <main className="flex flex-col gap-4 p-4">
      <div>
        <Button label="Read" onClick={noop}>
          Read
        </Button>
      </div>
      <div className="flex h-40 w-[526px] flex-col">
        <GraphLayoutView
          layout={layout}
          panes={panes}
          bodies={{ left: body, right: body }}
          active={() => true}
        />
      </div>
      <div className="flex w-[248px] flex-col">
        <GraphLayoutView
          layout={dock}
          panes={{
            left: { ...panes.left, label: "Chat" },
            right: { ...panes.right, label: "Tools" },
          }}
          bodies={{ left: composer, right: body }}
          active={() => true}
          frame={{ solution: dockRead, dispatch: noop }}
        />
      </div>
    </main>
  ),
);
