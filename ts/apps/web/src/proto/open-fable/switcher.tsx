/**
 * The protoui switcher: a fixed bottom-center pill, deliberately foreign to the house look, synced
 * to `?variant=`. Left and right arrows cycle unless focus is typing or steering a control that
 * owns the arrows. Dev builds only.
 */
import { useEffect, useRef } from "react";

export interface Variant {
  readonly id: string;
  readonly name: string;
}

const OWNS_ARROWS =
  'input, textarea, select, [contenteditable], .cm-editor, [role="listbox"], [role="grid"], [role="menu"], [role="menuitem"], [role="radiogroup"], [role="separator"], [role="slider"], [popover], dialog';

export function VariantSwitcher(p: {
  variants: readonly Variant[];
  value: string;
  onChange: (id: string) => void;
}) {
  const at = Math.max(
    0,
    p.variants.findIndex((v) => v.id === p.value),
  );
  const step = (by: number) =>
    p.onChange(p.variants[(at + by + p.variants.length) % p.variants.length]!.id);
  // The frame can mount a route twice (one copy hidden); only the visible pill answers keys.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!nav.current?.checkVisibility()) return;
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if ((e.target as Element | null)?.closest?.(OWNS_ARROWS)) return;
      e.preventDefault();
      step(e.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const v = p.variants[at]!;
  return (
    <nav ref={nav} className="of-switcher" aria-label="Prototype variant">
      <button type="button" aria-label="Previous variant" onClick={() => step(-1)}>
        ←
      </button>
      <span aria-live="polite">
        <b>{v.id.toUpperCase()}</b> — {v.name}
      </span>
      <button type="button" aria-label="Next variant" onClick={() => step(1)}>
        →
      </button>
    </nav>
  );
}
