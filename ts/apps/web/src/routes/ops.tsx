import { createFileRoute } from "@tanstack/react-router";
import { lazy } from "react";
import { DrawingBoundary } from "#/route/plain-route";

const OpsRoute = lazy(() => import("#/ops/mount").then((m) => ({ default: m.OpsRoute })));

/** /ops?op=<operation>&actionId=<receipt>: the Host API console. */
export const Route = createFileRoute("/ops")({
  component: () => (
    <DrawingBoundary>
      <OpsRoute />
    </DrawingBoundary>
  ),
});
