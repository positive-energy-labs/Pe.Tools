/**
 * The labelled empty. `story` (nothing in scope vs filtered to nothing) and `exit` are required,
 * and the exit renders on the surface, not in a title.
 */
import type { ReactNode } from "react";
import { tv } from "../../lib/tv";

import "./lang.css";

export const emptyMark = tv({ base: "m-0 t-title face-display" });

export function EmptyState({
  story,
  exit,
  children,
}: {
  story: "scope" | "filter";
  exit: string;
  children: ReactNode;
}) {
  return (
    <span
      className="block whitespace-normal wrap-anywhere t-small text-ink-2 first-letter:uppercase"
      data-story={story}
    >
      {children}
      <span className="text-ink before:text-ink-mute before:content-['_—_']">{exit}</span>
    </span>
  );
}
