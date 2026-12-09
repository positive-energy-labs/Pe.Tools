import { createFileRoute } from "@tanstack/react-router";
import { lazy } from "react";
import { DrawingBoundary } from "#/route/plain-route";

const PageRoute = lazy(() => import("#/page/mount").then((m) => ({ default: m.PageRoute })));

/** /page?page=<Page>&target=<document>: one Page on its document (ADR 0062). */
export const Route = createFileRoute("/page")({
  component: () => (
    <DrawingBoundary>
      <PageRoute />
    </DrawingBoundary>
  ),
});
