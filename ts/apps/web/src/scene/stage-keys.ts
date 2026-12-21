import { useKeys, chordLabel, type Key } from "@pe/ui/write";
import { gestureHelp, ORBIT_GESTURES } from "@pe/web-kernel/scene/gestures";
import type { RefObject } from "react";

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
