import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import type { Variant } from "#/prototypes/ui-spike/shell";

/**
 * /ui-spike-proto: a disposable protoui round comparing two component foundations under one
 * light. `?variant=uisdk` is Vercel's UI SDK, `?variant=native` is owned Chromium platform code.
 * Everything lives under `src/prototypes/ui-spike/`; delete that folder and this file to clean up.
 */
const VariantUiSdk = lazy(() => import("#/prototypes/ui-spike/variant-uisdk"));
const VariantNative = lazy(() => import("#/prototypes/ui-spike/variant-native"));

export const Route = createFileRoute("/ui-spike-proto")({
  validateSearch: (search: Record<string, unknown>): { variant: Variant } => ({
    variant: search.variant === "native" ? "native" : "uisdk",
  }),
  component: UiSpike,
});

function UiSpike() {
  const { variant } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const onVariant = (next: Variant) =>
    void navigate({ search: (prev) => ({ ...prev, variant: next }) });
  return (
    <Suspense fallback={<p className="p-4">Drawing variant…</p>}>
      {variant === "native" ? (
        <VariantNative onVariant={onVariant} />
      ) : (
        <VariantUiSdk onVariant={onVariant} />
      )}
    </Suspense>
  );
}
