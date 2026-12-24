import { Pane, Split } from "@pe/ui/pane";
import { createFileRoute } from "@tanstack/react-router";
import { lazy } from "react";
import { DrawingBoundary } from "#/route/plain-route";

const PageRoute = lazy(() => import("#/page/mount").then((m) => ({ default: m.PageRoute })));

export const Route = createFileRoute("/page")({
  component: () => (
    <DrawingBoundary>
      <PageRoute
        beside={(page, grid) => (
          <Split
            id="page-grid"
            axis="row"
            sized={{ side: "end", px: 520 }}
            startSide={{ floor: 320 }}
            endSide={{ floor: 320, fold: "Grid" }}
            start={page}
            end={grid}
          />
        )}
        pane={(actions, body) => (
          <Pane
            id="page-grid"
            title="Grid"
            help="Type the Pod’s values for each element its Page lists"
            scroll="clip"
            body="flush"
            actions={actions}
          >
            {body}
          </Pane>
        )}
      />
    </DrawingBoundary>
  ),
});
