import { createFileRoute } from "@tanstack/react-router";
import { lazy } from "react";
import { DrawingBoundary, PlainRoute } from "#/route/plain-route";

const Swatch = lazy(() => import("#/design-system/mount").then((m) => ({ default: m.Swatch })));

/** /design-system: the one browsable swatch. Its satellite is `design-system_.revit.tsx`. */
export const Route = createFileRoute("/design-system")({ component: DesignSystem });

function DesignSystem() {
  return (
    <PlainRoute
      route="design-system"
      panes={{
        main: {
          node: (
            <DrawingBoundary>
              <Swatch />
            </DrawingBoundary>
          ),
        },
      }}
    />
  );
}
