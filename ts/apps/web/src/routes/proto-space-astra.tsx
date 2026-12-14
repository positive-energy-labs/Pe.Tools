import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@pe/ui/write";
import { Corridor } from "#/proto/space-astra/corridor";
import { Lab } from "#/proto/space-astra/lab";
import { Studio } from "#/proto/space-astra/studio";
import { Walk } from "#/proto/space-astra/walk";
import "#/proto/space-astra/workspace.css";

const modes = [
  ["a", "Steer"],
  ["b", "Prove"],
  ["c", "Curate"],
  ["d", "Walk"],
] as const;
type Variant = (typeof modes)[number][0];
export const Route = createFileRoute("/proto-space-astra")({
  validateSearch: (search: Record<string, unknown>) => ({
    variant: modes.find(([key]) => key === search.variant)?.[0] ?? "a",
    picture: typeof search.picture === "string" ? search.picture : undefined,
  }),
  component: Portal,
});
// The desk can retain two outlets. Elect the next mounted outlet when its predecessor leaves.
const outlets = new Set<(owner: boolean) => void>();
function Portal() {
  const [owner, elect] = useState(false);
  useEffect(() => {
    outlets.add(elect);
    elect(outlets.size === 1);
    return () => {
      outlets.delete(elect);
      outlets.values().next().value?.(true);
    };
  }, []);
  return owner && import.meta.env.DEV ? createPortal(<Workspace />, document.body) : null;
}
function Workspace() {
  const { variant, picture } = Route.useSearch();
  const navigate = Route.useNavigate();
  function go(v: Variant) {
    void navigate({ search: { variant: v, picture: v === "c" ? picture : undefined } });
  }
  useEffect(() => {
    function cycle(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.metaKey ||
        e.altKey ||
        e.ctrlKey ||
        e.shiftKey ||
        !(e.key === "ArrowLeft" || e.key === "ArrowRight") ||
        (e.target instanceof Element &&
          e.target.closest("input,textarea,select,[contenteditable],[role=slider],[data-handle]"))
      )
        return;
      e.preventDefault();
      go(
        modes[
          (modes.findIndex(([id]) => id === variant) + (e.key === "ArrowRight" ? 1 : 3)) % 4
        ][0],
      );
    }
    window.addEventListener("keydown", cycle);
    return () => window.removeEventListener("keydown", cycle);
  });
  return (
    <div data-space-astra={variant} data-ground="page">
      {variant === "a" ? (
        <Corridor />
      ) : variant === "b" ? (
        <Lab />
      ) : variant === "c" ? (
        <Studio key={picture} picture={picture} />
      ) : (
        <Walk />
      )}
      <nav aria-label="Prototype alternatives" data-ground="artifact">
        {modes.map(([v, name]) => (
          <Button
            kind="quiet"
            key={v}
            label={v.toUpperCase() + " · " + name}
            pressed={v === variant}
            onPress={() => go(v)}
          />
        ))}
      </nav>
    </div>
  );
}
