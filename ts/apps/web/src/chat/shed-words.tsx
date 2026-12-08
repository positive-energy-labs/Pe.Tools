/**
 * Words that yield whole, last first. A label made of ranked words (most important first) keeps
 * one line; when the line is too short the last word leaves entirely, then the next, so the reader
 * never gets "Claud…". Pure layout: the words wrap onto a clipped second line. The zero-width lead
 * lets even the first word leave, so a too-narrow box shows nothing rather than a cut word.
 * Consumers: Pea's provider control (model, then reasoning). The full words belong in the owner's
 * tooltip or accessible name, since a shed word is gone from the screen. The line is one text line
 * tall and words sit 0.3em apart; words that are presses set `--shed-line` to their height and
 * `--shed-gap` to their spacing (geometry at the call site).
 */
import { Children, type ReactNode } from "react";
import "@pe/kit/lang/lang.css";

export function ShedWords({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-[var(--shed-line,1lh)] min-w-0 flex-wrap items-baseline gap-x-[var(--shed-gap,0.3em)] overflow-hidden">
      <span aria-hidden className="-me-[var(--shed-gap,0.3em)] w-0" />
      {Children.toArray(children).map((word, index) => (
        <span key={index} className="whitespace-nowrap">
          {word}
        </span>
      ))}
    </span>
  );
}
