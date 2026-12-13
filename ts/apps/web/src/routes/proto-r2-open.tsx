import { createFileRoute, useRouter } from "@tanstack/react-router";
import { lazy } from "react";
import { DrawingBoundary } from "#/route/plain-route";
import { navigateAddress, useAddressVisit } from "#/route/url";
import type { OpenView } from "#/proto/r2-open/index";

const ProtoR2Open = lazy(() =>
  import("#/proto/r2-open/index").then((m) => ({ default: m.ProtoR2Open })),
);

const VIEWS: readonly OpenView[] = ["timetable", "chart"];
const MODES = ["live", "fixture"] as const;

interface SearchParams {
  view?: OpenView;
  mode?: "live" | "fixture";
  engine?: string;
}

/**
 * /proto-r2-open — Round 2 Synthesis Plane 4: Machine
 * ("Timetable + Year-Latitude Chart + Holdings Cockpit")
 */
export const Route = createFileRoute("/proto-r2-open")({
  validateSearch: (search: Record<string, unknown>): SearchParams => ({
    view: VIEWS.find((v) => v === search.view),
    mode: MODES.find((m) => m === search.mode),
    engine: typeof search.engine === "string" && search.engine ? search.engine : undefined,
  }),
  component: ProtoR2OpenRoute,
});

function ProtoR2OpenRoute() {
  const { view = "timetable", mode, engine } = Route.useSearch();
  const router = useRouter();
  const visit = useAddressVisit();

  return (
    <DrawingBoundary>
      <ProtoR2Open
        view={view}
        initialMode={mode}
        initialEngine={engine}
        onView={(next) =>
          void navigateAddress(visit(), router, {
            to: "/proto-r2-open",
            search: (prev: Record<string, unknown>) => ({ ...prev, view: next }),
          })
        }
      />
    </DrawingBoundary>
  );
}
