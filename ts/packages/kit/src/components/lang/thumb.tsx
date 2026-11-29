/**
 * A thumbnail tile: a picture, or a glyph where there is no picture, on a hairline edge. What the
 * person added wears the commit underline; what a machine made does not (house law 8: two marks).
 * It is a press; the caller says what the press does. It is square and as tall as its row, so the
 * row's height (set at the call site) sizes it.
 * Consumers: Pea's composer capture strip. A family browser's thumbnails and a transcript's
 * attached images are the same tile.
 */
import type { ComponentPropsWithRef, ReactNode } from "react";
import { reachProps } from "./reach";
import "./lang.css";

export function Thumb({
  src,
  glyph,
  label,
  mine,
  ...button
}: Omit<ComponentPropsWithRef<"button">, "children" | "aria-label" | "className"> & {
  /** The picture; absent, the glyph stands in. */
  src?: string;
  glyph?: ReactNode;
  /** The tile's name: its accessible name and the picture's alt. */
  label: string;
  /** The person added this (an attachment), rather than a machine capturing it. */
  mine?: boolean;
}) {
  return (
    <button
      type="button"
      {...reachProps()}
      {...button}
      aria-label={label}
      data-mine={mine ? "" : undefined}
      className="flex aspect-square h-full shrink-0 cursor-pointer items-center justify-center overflow-hidden border border-line bg-transparent p-0 text-ink-2 opacity-85 hover:opacity-100 focus-visible:opacity-100 data-mine:shadow-[inset_0_-2px_0_var(--pe-commit)] [&>svg]:size-[0.9em]"
    >
      {src ? <img src={src} alt={label} className="h-full w-full object-cover" /> : glyph}
    </button>
  );
}
