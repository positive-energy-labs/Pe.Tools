import { createFileRoute } from "@tanstack/react-router";
import { lazy } from "react";
import { DrawingBoundary } from "#/route/plain-route";

const OpsRoute = lazy(() => import("#/ops/mount").then((m) => ({ default: m.OpsRoute })));

export const Route = createFileRoute("/ops")({
  component: () => (
    <DrawingBoundary>
      <OpsRoute />
    </DrawingBoundary>
  ),
});
