/** Stage bindings: one door for the chords, and the help sentence that teaches the same keys. */
import { useKeys, chordLabel, type Key } from "@pe/ui/write";
import { gestureHelp, ORBIT_GESTURES } from "@pe/web-kernel/scene/gestures";
import type { RefObject } from "react";

/**
 * Every stage chord, Escape included, binds on the stage's own element, so it answers only while
 * focus is in the picture and never eats another surface's Escape (gap F9: on `<body>` it ate the
 * manual's). The returned sentence is the picture pane's help.
 */
export function useStageKeys(
  keys: readonly (Key & { says: string })[],
  stage: RefObject<HTMLElement | null>,
  orbit: boolean,
): string {
  useKeys(keys, stage);
  return [
    orbit ? gestureHelp(ORBIT_GESTURES) : "",
    ...keys.map((key) => `${chordLabel(key.chord)}: ${key.says}`),
  ]
    .filter(Boolean)
    .join(" · ");
}
