import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { StandardsPlaneMount, type StandardsSearch } from "#/proto/r2-standards";

export const Route = createFileRoute("/proto-r2-standards")({
  validateSearch: (raw: Record<string, unknown>): StandardsSearch => ({
    ...(typeof raw.adopt === "string" && raw.adopt ? { adopt: raw.adopt } : {}),
    ...(typeof raw.item === "string" && raw.item ? { item: raw.item } : {}),
    ...(raw.mode === "live" || raw.mode === "fixture" ? { mode: raw.mode } : {}),
    ...(typeof raw.family === "string" && raw.family ? { family: raw.family } : {}),
    ...(typeof raw.schedule === "string" && raw.schedule ? { schedule: raw.schedule } : {}),
  }),
  component: ProtoR2StandardsRoute,
});

function ProtoR2StandardsRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate();

  return (
    <StandardsPlaneMount
      search={search}
      onSearch={(patch) => {
        void navigate({
          to: "/proto-r2-standards",
          search: (prev) => ({ ...prev, ...patch }),
          replace: false,
        });
      }}
      onNavigateRoute={(to, query) => {
        void navigate({
          to: to as "/proto-r2-standards",
          search: query as never,
        });
      }}
    />
  );
}
