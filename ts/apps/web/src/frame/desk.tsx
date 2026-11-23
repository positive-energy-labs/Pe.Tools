import { pane, split } from "@pe/agent-contracts";
import { GraphLayoutView } from "@pe/kit";
import { paneFrame } from "@pe/web-kernel/route/body";
import { FrameRoot, useDockParts, type FrameProps } from "./index";
import { useFrameSolve } from "./pose";

/** The Desk variant: Places leave the tools head for their own drawer column, the tools take the
 * subject's start, and Pea sits at the end as the sized support. Same slots, pose and solve. */
const DESK = split(
  "desk",
  {
    axis: "h",
    sized: "end",
    size: 380,
    minSize: 280,
    minOtherSize: 420,
    rails: { start: { title: "tools" }, end: { title: "pea" } },
  },
  pane("end"),
  pane("start"),
);
const DESK_PANES = {
  end: { label: "tools", purpose: "Retained tool routes", draws: [], verbs: [] },
  start: { label: "pea", purpose: "Conversation", draws: [], verbs: [] },
};

export function DeskFrame(props: FrameProps) {
  const frame = useFrameSolve(DESK, "frame:desk");
  const parts = useDockParts(props, frame.dispatch, "end");
  return (
    <FrameRoot>
      <div className="flex min-h-0 min-w-0 flex-1">
        {frame.solution.compact ? null : (
          <nav
            aria-label="Places"
            data-surface="support"
            className="flex w-48 shrink-0 flex-col gap-1 overflow-y-auto p-(--gutter) hairline-r [&_[data-slot=route-tabs]]:flex-col [&_[data-slot=route-tabs]]:items-stretch"
          >
            {parts.tabs}
            {parts.actions}
          </nav>
        )}
        <div ref={frame.host} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <GraphLayoutView
            layout={DESK}
            panes={DESK_PANES}
            active={() => true}
            frame={frame}
            bodies={{
              end: (body) =>
                body(parts.tools, {
                  ...paneFrame("fill"),
                  tabs: frame.solution.compact ? (
                    <>
                      {parts.tabs}
                      {parts.toolHead}
                    </>
                  ) : (
                    parts.toolHead
                  ),
                }),
              start: (body) => body(parts.pea, { ...paneFrame("fill"), tabs: parts.peaHead }),
            }}
          />
        </div>
      </div>
    </FrameRoot>
  );
}
