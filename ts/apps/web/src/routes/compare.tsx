import { createFileRoute, useSearch } from "@tanstack/react-router";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { CompareView, compareSearch } from "#/work/compare-view";

export const Route = createFileRoute("/compare")({
  validateSearch: compareSearch,
  component: CompareRoute,
});

function CompareRoute() {
  const { left, right, sweep, from } = Route.useSearch();
  const target = useSearch({
    strict: false,
    select: (search) => documentKeySchema.safeParse(search.target).data ?? null,
  });
  return (
    <CompareView
      key={target ?? "none"}
      document={target}
      left={left}
      right={right}
      sweep={sweep ?? null}
      from={from ?? null}
    />
  );
}
