import { createFileRoute } from "@tanstack/react-router";
import { lazy } from "react";
import { DrawingBoundary } from "#/route/plain-route";

const RunsRoute = lazy(() => import("#/runs/mount").then((m) => ({ default: m.RunsRoute })));

export const Route = createFileRoute("/runs")({
  component: () => (
    <DrawingBoundary>
      <RunsRoute />
    </DrawingBoundary>
  ),
});
