/**
 * /proto-family-fable: the Family & Families cleanroom round (protoui). Four structurally
 * different answers under one stand-in Work; `?variant=` picks one. Throwaway: the winner is
 * rewritten to production standard and this folder, its route and the switcher are deleted.
 */
import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import "./family-fable.css";
import { useQuery } from "./nav";
import { FoundryProvider } from "./store";
import { VariantLedger } from "./variant-a";
import { VariantBench } from "./variant-b";
import { VariantProof } from "./variant-c";
import { VariantTimetable } from "./variant-d";

export const VARIANTS = [
  { id: "a", name: "Ledger", says: "one grid, scope zooms project → family", view: VariantLedger },
  { id: "b", name: "Bench", says: "one family as a drawing with its wiring", view: VariantBench },
  { id: "c", name: "Proof sheet", says: "the cut sheet is the workspace", view: VariantProof },
  {
    id: "d",
    name: "Timetable",
    says: "the fleet, patch step by patch step",
    view: VariantTimetable,
  },
] as const;

/** Places where an arrow key already means something: typing, grids, lists, radio groups, editors. */
const OWNS_ARROWS =
  'input,textarea,select,[contenteditable="true"],[role="grid"],[role="listbox"],[role="menu"],[role="option"],[role="button"],fieldset,.cm-editor,dialog,[popover]';

/**
 * The shell has no manifest entry for this route, so it has no tool sheet to put it on: it mounts
 * the route in Pea's narrow pane and again, hidden, under the desk. This round stays out of the
 * shared manifest (throwaway, typed-URL only), so one instance claims the window below the shell's
 * top line and draws there. Registering the winner in the manifest deletes all of this.
 */
let owner: symbol | null = null;
export function FamilyFableRound() {
  const [me] = useState(() => Symbol("round"));
  const [top, setTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (owner) return;
    owner = me;
    setTop(document.querySelector("[data-r4-desk]")?.getBoundingClientRect().top ?? 0);
    return () => void (owner = null);
  }, [me]);
  if (top === null) return null;
  return createPortal(
    <div data-ground="recess" className="pf-window" style={{ insetBlockStart: top }}>
      <Round />
    </div>,
    document.body,
  );
}

function Round() {
  const [variant, setVariant] = useQuery("variant", "a");
  const index = Math.max(
    0,
    VARIANTS.findIndex((v) => v.id === variant),
  );
  const current = VARIANTS[index]!;
  const cycle = (d: number) =>
    setVariant(VARIANTS[(index + d + VARIANTS.length) % VARIANTS.length]!.id);
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if ((e.target as Element | null)?.closest?.(OWNS_ARROWS)) return;
      e.preventDefault();
      cycle(e.key === "ArrowLeft" ? -1 : 1);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });
  const View = current.view;
  return (
    <FoundryProvider>
      <View />
      {import.meta.env.DEV && (
        <div className="pf-switcher" role="group" aria-label="Prototype variants">
          <button type="button" aria-label="Previous variant" onClick={() => cycle(-1)}>
            ←
          </button>
          <span className="pf-switcher-name" aria-label={`${current.name}: ${current.says}`}>
            {current.id.toUpperCase()} — {current.name}
          </span>
          <button type="button" aria-label="Next variant" onClick={() => cycle(1)}>
            →
          </button>
        </div>
      )}
    </FoundryProvider>
  );
}
