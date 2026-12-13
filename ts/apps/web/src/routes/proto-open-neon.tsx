import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { OpenNeonProto, type VariantKey } from "#/proto/open-neon/index";

const VALID_VARIANTS = new Set<VariantKey>(["a", "b", "c", "d"]);

function parseVariant(raw: unknown): VariantKey {
  if (typeof raw === "string") {
    const lower = raw.toLowerCase() as VariantKey;
    if (VALID_VARIANTS.has(lower)) return lower;
  }
  return "a";
}

export const Route = createFileRoute("/proto-open-neon")({
  validateSearch: (search: Record<string, unknown>): { variant: VariantKey } => ({
    variant: parseVariant(search.variant),
  }),
  component: ProtoOpenNeonRoute,
});

function ProtoOpenNeonRoute() {
  const { variant } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  const setVariant = (next: VariantKey) => {
    void navigate({
      search: (prev) => ({ ...prev, variant: next }),
      replace: true,
    });
  };

  return <OpenNeonProto variant={variant} onVariant={setVariant} />;
}
