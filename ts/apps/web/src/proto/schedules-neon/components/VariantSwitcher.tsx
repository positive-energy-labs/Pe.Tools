import { useEffect } from "react";

export type VariantId = "a" | "b" | "c" | "d";

export interface VariantMeta {
  readonly id: VariantId;
  readonly code: string;
  readonly name: string;
  readonly pitch: string;
}

export const VARIANTS: readonly VariantMeta[] = [
  {
    id: "a",
    code: "A",
    name: "Timetable Workbench",
    pitch: "Unified lenses (Live / Spec / Batch) + foldable timetable roster + fixed cell ledger",
  },
  {
    id: "b",
    code: "B",
    name: "Zero-Chrome Sheet",
    pitch:
      "100%-width spreadsheet + Excel Revit binding bar + bottom workbook tabs + slide drawers",
  },
  {
    id: "c",
    code: "C",
    name: "Dual-Plane Companion",
    pitch:
      "Live grid paired side-by-side with interactive PDF BBox plate, Spec linker & Blast review",
  },
  {
    id: "d",
    code: "D",
    name: "Atlas & Pipeline",
    pitch:
      "Project-wide 29-schedule cartography matrix + visual $include pipeline + cross-schedule ripple",
  },
];

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return Boolean(target.closest(".cm-editor, [role='textbox'], [role='grid']"));
}

interface VariantSwitcherProps {
  readonly value: VariantId;
  readonly onChange: (next: VariantId) => void;
}

/**
 * Fixed bottom-center protoui switcher pill (`← A — Name →`), synced to `?variant=`,
 * arrow-key cycling disabled while typing in inputs or navigating the grid, gated out of prod.
 */
export function VariantSwitcher({ value, onChange }: VariantSwitcherProps) {
  const index = VARIANTS.findIndex((v) => v.id === value);
  const current = VARIANTS[index >= 0 ? index : 0]!;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (isTypingTarget(e.target)) return;
      e.preventDefault();
      const delta = e.key === "ArrowRight" ? 1 : -1;
      const next = VARIANTS[(index + delta + VARIANTS.length) % VARIANTS.length]!;
      onChange(next.id);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [index, onChange]);

  if (!import.meta.env.DEV) return null;

  const step = (delta: number) => {
    const next = VARIANTS[(index + delta + VARIANTS.length) % VARIANTS.length]!;
    onChange(next.id);
  };

  return (
    <nav className="sn-proto-pill" aria-label="Prototype variant switcher">
      <button type="button" aria-label="Previous variant" onClick={() => step(-1)}>
        ←
      </button>
      {VARIANTS.map((v) => (
        <button
          key={v.id}
          type="button"
          aria-current={v.id === current.id ? "true" : undefined}
          onClick={() => onChange(v.id)}
        >
          {v.id === current.id ? `${v.code} — ${v.name}` : v.code}
        </button>
      ))}
      <button type="button" aria-label="Next variant" onClick={() => step(1)}>
        →
      </button>
    </nav>
  );
}
