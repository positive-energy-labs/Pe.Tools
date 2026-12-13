import { useEffect } from "react";

export type VariantKey = "a" | "b" | "c" | "d";

export interface VariantMeta {
  readonly key: VariantKey;
  readonly letter: string;
  readonly name: string;
  readonly tagline: string;
}

export const VARIANTS: readonly VariantMeta[] = [
  {
    key: "a",
    letter: "A",
    name: "Timetable & Launch Ticket",
    tagline: "Document-first timetable + tactile fill-in-the-blank SDK sentence",
  },
  {
    key: "b",
    letter: "B",
    name: "Engine Bays & Live Manifest",
    tagline: "Session-first cockpit + intent-preset slide-out launch drawer",
  },
  {
    key: "c",
    letter: "C",
    name: "The Patch Bay",
    tagline: "Unified live spatial topology + SVG patch cords & inline wire flags",
  },
  {
    key: "d",
    letter: "D",
    name: "Command Bar & Signal Ledger",
    tagline: "Keyboard-first tokenized omnibox + virtualized @pe/ui/grid blotter",
  },
];

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  if (target.closest("[role='textbox'], [role='combobox'], .cm-editor")) return true;
  return false;
}

/**
 * Fixed bottom-center protoui switcher pill, deliberately styled foreign to the house surface
 * and gated out of production builds (`import.meta.env.DEV`).
 */
export function VariantSwitcher(p: { variant: VariantKey; onSelect: (next: VariantKey) => void }) {
  const index = Math.max(
    0,
    VARIANTS.findIndex((v) => v.key === p.variant),
  );
  const current = VARIANTS[index] ?? VARIANTS[0]!;

  const step = (delta: number) => {
    const nextIndex = (index + delta + VARIANTS.length) % VARIANTS.length;
    p.onSelect(VARIANTS[nextIndex]!.key);
  };

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target)) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        step(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        step(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (!import.meta.env.DEV) return null;

  return (
    <nav
      aria-label="Prototype variant switcher"
      data-proto-switcher=""
      className="fixed bottom-3 left-1/2 z-50 flex -translate-x-1/2 items-center gap-1 rounded-full border border-neutral-600 bg-neutral-950/95 px-2 py-1 text-neutral-100 shadow-2xl backdrop-blur-md"
      style={{ fontFamily: "var(--font-mono)" }}
    >
      <button
        type="button"
        aria-label="Previous variant"
        onClick={() => step(-1)}
        className="rounded-full px-2 py-0.5 text-neutral-300 hover:bg-neutral-800 hover:text-white"
      >
        ←
      </button>
      <div className="flex items-center gap-1 px-1">
        {VARIANTS.map((v) => (
          <button
            key={v.key}
            type="button"
            onClick={() => p.onSelect(v.key)}
            aria-current={v.key === current.key ? "page" : undefined}
            className={`rounded-full px-2 py-0.5 text-[11px] transition-colors ${
              v.key === current.key
                ? "bg-amber-400 font-semibold text-neutral-950"
                : "text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100"
            }`}
            title={`${v.letter} — ${v.name}: ${v.tagline}`}
          >
            {v.letter}
          </button>
        ))}
      </div>
      <span className="max-w-56 truncate px-1 text-[11px] text-amber-300">
        {current.letter} — {current.name}
      </span>
      <button
        type="button"
        aria-label="Next variant"
        onClick={() => step(1)}
        className="rounded-full px-2 py-0.5 text-neutral-300 hover:bg-neutral-800 hover:text-white"
      >
        →
      </button>
    </nav>
  );
}
