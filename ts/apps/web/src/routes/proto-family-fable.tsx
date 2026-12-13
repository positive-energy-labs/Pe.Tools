import { createFileRoute } from "@tanstack/react-router";
import { lazy } from "react";

const Round = lazy(() =>
  import("#/proto/family-fable").then((m) => ({ default: m.FamilyFableRound })),
);

const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/**
 * /proto-family-fable: throwaway protoui round for Family & Families (Family Foundry).
 * Typed-URL only; `?variant=a|b|c|d` picks the concept, the other keys are each concept's place.
 */
export const Route = createFileRoute("/proto-family-fable")({
  validateSearch: (search: Record<string, unknown>) => ({
    variant: text(search.variant),
    scope: text(search.scope),
    flip: text(search.flip),
    view: text(search.view),
    page: text(search.page) ?? (typeof search.page === "number" ? String(search.page) : undefined),
    tab: text(search.tab),
    patch: text(search.patch),
    face: text(search.face),
    family: text(search.family),
  }),
  component: () => <Round />,
});
