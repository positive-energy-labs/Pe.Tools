import { createFileRoute, useRouter } from "@tanstack/react-router";
import { lazy } from "react";
import { DrawingBoundary } from "#/route/plain-route";
import { navigateAddress, useAddressVisit } from "#/route/url";
import type { VariantId } from "#/proto/open-fable/index";

const OpenFable = lazy(() =>
  import("#/proto/open-fable/index").then((m) => ({ default: m.OpenFable })),
);
const IDS = ["a", "b", "c", "d"] as const;

/**
 * /proto-open-fable?variant=a|b|c|d: a throwaway protoui route (cleanroom round, 2026-12-13).
 * Typed-URL only; delete with the round. Fixture-backed: it never calls the host.
 */
export const Route = createFileRoute("/proto-open-fable")({
  validateSearch: (search: Record<string, unknown>): { variant?: VariantId } => ({
    variant: IDS.find((id) => id === search.variant),
  }),
  component: ProtoOpenFable,
});

function ProtoOpenFable() {
  const { variant = "a" } = Route.useSearch();
  const router = useRouter();
  const visit = useAddressVisit();
  return (
    <DrawingBoundary>
      <OpenFable
        variant={variant}
        onVariant={(next) =>
          void navigateAddress(visit(), router, {
            to: "/proto-open-fable",
            search: (prev: Record<string, unknown>) => ({ ...prev, variant: next }),
          })
        }
      />
    </DrawingBoundary>
  );
}
