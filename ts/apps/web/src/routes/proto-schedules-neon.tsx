import { lazy, Suspense } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Loading } from "@pe/ui/pane";
import type { VariantId } from "#/proto/schedules-neon/components/VariantSwitcher";

const SchedulesProtoMount = lazy(() =>
  import("#/proto/schedules-neon/mount").then((m) => ({ default: m.SchedulesProtoMount })),
);

const VALID_VARIANTS = new Set<VariantId>(["a", "b", "c", "d"]);

function parseVariant(raw: unknown): VariantId {
  if (typeof raw === "string") {
    const low = raw.toLowerCase() as VariantId;
    if (VALID_VARIANTS.has(low)) return low;
  }
  return "a";
}

export const Route = createFileRoute("/proto-schedules-neon")({
  validateSearch: (search: Record<string, unknown>): { variant?: VariantId } => ({
    variant: search.variant !== undefined ? parseVariant(search.variant) : undefined,
  }),
  component: ProtoSchedulesNeonRoute,
});

function ProtoSchedulesNeonRoute() {
  const { variant } = Route.useSearch();
  const navigate = Route.useNavigate();
  const active: VariantId = variant ?? "a";

  const onVariantChange = (next: VariantId) => {
    void navigate({
      search: (prev) => ({ ...prev, variant: next }),
      replace: true,
    });
  };

  return (
    <Suspense fallback={<Loading what="loading Schedules prototype" />}>
      <SchedulesProtoMount variant={active} onVariantChange={onVariantChange} />
    </Suspense>
  );
}
