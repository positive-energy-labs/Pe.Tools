import { createFileRoute } from "@tanstack/react-router";
import { FamilyFoundryStudio } from "#/proto/r2-family";

export const Route = createFileRoute("/proto-r2-family")({
  component: FamilyFoundryStudio,
});
