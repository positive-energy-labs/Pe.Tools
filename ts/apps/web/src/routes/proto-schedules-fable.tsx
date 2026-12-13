import { createFileRoute } from "@tanstack/react-router";
import { lazy, useCallback } from "react";
import { DrawingBoundary } from "#/route/plain-route";
import type { Search } from "#/proto/schedules-fable/mount";

const SchedulesProto = lazy(() =>
  import("#/proto/schedules-fable/mount").then((m) => ({ default: m.SchedulesProto })),
);

const KEYS = ["variant", "schedule", "lens", "spec", "change"] as const;

/**
 * /proto-schedules-fable?variant=a|b|c|d: the Schedules cleanroom round (protoui). A throwaway
 * route over a fixture project; it reads no Host and writes no model. Delete with the round.
 */
export const Route = createFileRoute("/proto-schedules-fable")({
  validateSearch: (search: Record<string, unknown>): Search =>
    Object.fromEntries(
      KEYS.flatMap((key) => (typeof search[key] === "string" ? [[key, search[key]]] : [])),
    ),
  component: ProtoSchedules,
});

function ProtoSchedules() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const go = useCallback(
    (patch: Partial<Search>, replace?: boolean) =>
      void navigate({ search: (was) => ({ ...was, ...patch }), replace }),
    [navigate],
  );
  return (
    <DrawingBoundary>
      <SchedulesProto search={search} go={go} />
    </DrawingBoundary>
  );
}
