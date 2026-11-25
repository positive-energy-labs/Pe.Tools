import type { CSSProperties } from "react";
import { Button } from "./button";
import "./pane-ear.css";

export function PaneEar({
  title,
  side,
  split,
  folded,
  expands,
  refusal,
  onPress,
  style,
}: {
  title: string;
  side: "start" | "end";
  split?: string;
  folded: boolean;
  expands?: string;
  refusal?: string;
  onPress: () => void;
  style?: CSSProperties;
}) {
  return (
    <Button
      kind="quiet"
      label={`${folded ? "Expand" : "Fold"} ${title}`}
      reason={folded ? undefined : `Fold ${title}`}
      aria-expanded={!folded}
      data-ear={side}
      data-slot={folded ? "pane-rail" : "pane-ear"}
      data-pane-rail-place={folded ? "corner" : undefined}
      data-pane-rail-side={folded ? side : undefined}
      data-pane-rail-split={folded ? split : undefined}
      data-expands={folded ? expands : undefined}
      refusal={refusal}
      onClick={onPress}
      style={style}
    >
      <span data-ear-mark="" aria-hidden />
      {folded && <span className="min-w-0 truncate t-sentence">{title}</span>}
    </Button>
  );
}
