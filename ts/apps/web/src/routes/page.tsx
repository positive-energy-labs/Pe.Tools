import { createFileRoute } from "@tanstack/react-router";
import { lazy } from "react";
import { DrawingBoundary } from "#/route/plain-route";

const PageRoute = lazy(() => import("#/page/mount").then((m) => ({ default: m.PageRoute })));

export const Route = createFileRoute("/page")({
  component: () => (
    <DrawingBoundary>
      <PageRoute />
    </DrawingBoundary>
  ),
});
