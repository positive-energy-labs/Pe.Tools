import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Workspace, modes } from "#/proto/r2-space/workspace";

export const Route = createFileRoute("/proto-r2-space")({
  validateSearch: (search: Record<string, unknown>) => ({
    mode: modes.find((m) => m === search.mode) ?? "steer",
    recipe: typeof search.recipe === "string" ? search.recipe : undefined,
  }),
  component: Portal,
});
// R4Frame may retain multiple outlets. Only the elected outlet holds a renderer and world.
const outlets = new Set<(owner: boolean) => void>();
function Portal() {
  const [owner, elect] = useState(false);
  const { mode, recipe } = Route.useSearch();
  const navigate = Route.useNavigate();
  useEffect(() => {
    outlets.add(elect);
    elect(outlets.size === 1);
    return () => {
      outlets.delete(elect);
      outlets.values().next().value?.(true);
    };
  }, []);
  if (!owner || !import.meta.env.DEV) return null;
  return createPortal(
    <Workspace
      key={recipe}
      mode={mode}
      address={recipe}
      go={(next) => void navigate({ search: { mode: next, recipe } })}
    />,
    document.body,
  );
}
