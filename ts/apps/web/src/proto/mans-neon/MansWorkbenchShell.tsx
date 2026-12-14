import { useEffect } from "react";
import { MansWorkbenchProvider } from "./store";
import { VariantASizingDesk } from "./VariantASizingDesk";
import { VariantBReconciliation } from "./VariantBReconciliation";
import { VariantCEngineeringFlow } from "./VariantCEngineeringFlow";
import { VariantDThermalAtlas } from "./VariantDThermalAtlas";
import type { VariantId } from "./types";
import "./mans-neon.css";

const VARIANTS: Array<{ id: VariantId; keyLabel: string; name: string }> = [
  { id: "a", keyLabel: "A", name: "Sizing Desk" },
  { id: "b", keyLabel: "B", name: "Knot & Balance" },
  { id: "c", keyLabel: "C", name: "Project Flow" },
  { id: "d", keyLabel: "D", name: "Thermal Atlas" },
];

export function MansWorkbenchShell({
  variant,
  onSelectVariant,
}: {
  variant: VariantId;
  onSelectVariant: (next: VariantId) => void;
}) {
  // Left/Right arrow key cycling for dev variant switcher (disabled while typing in inputs)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const idx = VARIANTS.findIndex((v) => v.id === variant);
        if (idx === -1) return;
        const nextIdx =
          e.key === "ArrowRight"
            ? (idx + 1) % VARIANTS.length
            : (idx - 1 + VARIANTS.length) % VARIANTS.length;
        onSelectVariant(VARIANTS[nextIdx]!.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [variant, onSelectVariant]);

  return (
    <MansWorkbenchProvider>
      <div className="mn-stage" data-proto-mans-neon-root="true" data-variant={variant}>
        {variant === "a" && <VariantASizingDesk />}
        {variant === "b" && <VariantBReconciliation />}
        {variant === "c" && <VariantCEngineeringFlow />}
        {variant === "d" && <VariantDThermalAtlas />}

        <nav className="mn-dev-switcher" aria-label="Prototype variant switcher">
          {VARIANTS.map((v) => (
            <button
              key={v.id}
              type="button"
              aria-current={variant === v.id ? "page" : undefined}
              onClick={() => onSelectVariant(v.id)}
            >
              <span className="mn-dev-key">{v.keyLabel}</span>
              <span>{v.name}</span>
            </button>
          ))}
        </nav>
      </div>
    </MansWorkbenchProvider>
  );
}
