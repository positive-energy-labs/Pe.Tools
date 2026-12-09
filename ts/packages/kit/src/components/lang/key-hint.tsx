import type { ReactNode } from "react";
import { Crosshair } from "lucide-react";

import { chordLabel, type Chord, type PointerKind } from "../../keys";
import { cn } from "../../lib/utils";

/** A quiet key label shared by menus, help, and controls. */
export function KeyHint({
  mute,
  hotkey,
  children,
}: { mute?: boolean } & (
  | { hotkey: Chord; children?: never }
  | { hotkey?: never; children: ReactNode }
)) {
  return (
    <kbd
      className={cn(
        "t-small inline-flex h-[calc(var(--item-h)-4px)] shrink-0 items-center justify-center rounded-sm border border-line px-1.5 font-sans",
        mute ? "text-ink-mute" : "text-ink-2",
      )}
    >
      {hotkey === undefined ? children : chordLabel(hotkey as Chord)}
    </kbd>
  );
}

export const SelectInRevitIcon = Crosshair;
export const SelectionBoxKey = () => <KeyHint>BX</KeyHint>;

const POINTER_META: Record<PointerKind, { word: string; button?: "left" | "right" | "wheel" }> = {
  drag: { word: "drag", button: "left" },
  "right-drag": { word: "right drag", button: "right" },
  wheel: { word: "wheel", button: "wheel" },
  pinch: { word: "pinch" },
  scroll: { word: "scroll", button: "wheel" },
  click: { word: "click", button: "left" },
  "double-click": { word: "double-click", button: "left" },
  hover: { word: "hover" },
};

function GestureGlyph({ pointer }: { pointer: PointerKind }) {
  const { word, button } = POINTER_META[pointer];
  return (
    <svg
      width={14}
      height={16}
      viewBox="0 0 14 16"
      role="img"
      aria-label={word}
      data-gesture={pointer}
      className="shrink-0 text-ink-2"
      fill="none"
      stroke="currentColor"
      strokeWidth={1}
    >
      {pointer === "pinch" ? (
        <path d="M2 14 6 10M2 10v4h4M12 2 8 6M12 6V2H8" />
      ) : (
        <>
          <rect x={2.5} y={1.5} width={9} height={13} rx={4.5} />
          <path d="M2.5 7h9M7 1.5V7" />
          {button === "left" ? <path d="M3 7V6a4 4 0 0 1 4-4v5z" fill="currentColor" /> : null}
          {button === "right" ? <path d="M11 7V6a4 4 0 0 0-4-4v5z" fill="currentColor" /> : null}
          {button === "wheel" ? (
            <rect x={6} y={3} width={2} height={4} fill="currentColor" />
          ) : null}
        </>
      )}
    </svg>
  );
}

export function GestureKey({
  pointer,
  keys = [],
}: {
  pointer?: PointerKind;
  keys?: readonly string[];
}) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap" data-gesture-key="">
      {keys.map((key, i) => (
        <KeyHint key={`${key}-${i}`}>{key}</KeyHint>
      ))}
      {keys.length && pointer ? <span className="text-ink-mute">+</span> : null}
      {pointer ? (
        <>
          <GestureGlyph pointer={pointer} />
          <span className="text-ink-2">{POINTER_META[pointer].word}</span>
        </>
      ) : null}
    </span>
  );
}
