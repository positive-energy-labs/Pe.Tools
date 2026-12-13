import { createFileRoute } from "@tanstack/react-router";
import { lazy, useCallback } from "react";
import { DrawingBoundary } from "#/route/plain-route";
import type { R2SheetSearch } from "#/proto/r2-sheet/mount";

const R2SheetProto = lazy(() =>
  import("#/proto/r2-sheet/mount").then((m) => ({ default: m.R2SheetProto })),
);

const KEYS = ["lens", "schedule", "source", "drawer", "change"] as const;

/**
 * `/proto-r2-sheet`: Round 2 Synthesis Plane 1 — Values ("Loom on Targets").
 * Fuses Sheet + Loom + Loaded Families over one target-keyed Values surface with real Live Revit
 * host op wiring (`revit.catalog.schedules`, `revit.detail.schedules`, `schedule.capture`,
 * `revit.catalog.loaded-families`) and honest Fixture fallback.
 */
export const Route = createFileRoute("/proto-r2-sheet")({
  validateSearch: (search: Record<string, unknown>): R2SheetSearch =>
    Object.fromEntries(
      KEYS.flatMap((key) => (typeof search[key] === "string" ? [[key, search[key]]] : [])),
    ),
  component: ProtoR2Sheet,
});

function ProtoR2Sheet() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const go = useCallback(
    (patch: Partial<R2SheetSearch>, replace?: boolean) =>
      void navigate({ search: (was) => ({ ...was, ...patch }), replace }),
    [navigate],
  );
  return (
    <DrawingBoundary>
      <R2SheetProto search={search} go={go} />
    </DrawingBoundary>
  );
}
