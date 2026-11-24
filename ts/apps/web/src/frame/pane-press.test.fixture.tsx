import "../styles.css";
import { createRoot } from "react-dom/client";
import { Button } from "@pe/kit/lang/button";
import { GraphLayoutView, type PaneApi } from "@pe/kit";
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

createRoot(document.getElementById("root")!).render(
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
  </main>,
);
