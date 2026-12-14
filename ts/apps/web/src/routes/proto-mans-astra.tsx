import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Workbench } from "#/proto/mans-astra/workbench";

export const Route = createFileRoute("/proto-mans-astra")({
  validateSearch: (search: Record<string, unknown>) => ({
    variant:
      typeof search.variant === "string" && /^[abcd]$/.test(search.variant) ? search.variant : "a",
  }),
  component: Mount,
});

// R4 can retain two route outlets. Transfer ownership if the first outlet disappears.
const outlets = new Set<(active: boolean) => void>();
function Mount() {
  const [active, setActive] = useState(false);
  const { variant } = Route.useSearch();
  const navigate = Route.useNavigate();
  useEffect(() => {
    outlets.add(setActive);
    setActive(outlets.values().next().value === setActive);
    return () => {
      outlets.delete(setActive);
      outlets.values().next().value?.(true);
    };
  }, []);
  return active && import.meta.env.DEV
    ? createPortal(
        <Workbench
          variant={variant}
          change={(variant) => void navigate({ search: { variant } })}
        />,
        document.body,
      )
    : null;
}
