/**
 * The one key door for `list/` (SPEC rows 8–16, L555, L575): every binding goes through
 * `@tanstack/react-hotkeys` scoped to a DOM target. Nothing else in this family listens for keys.
 */
import { useHotkeys, type Hotkey } from "@tanstack/react-hotkeys";
import type { RefObject } from "react";

/** A binding returns `false` to let the key through (native default, propagation); otherwise it is consumed. */
export type Bindings = Record<string, (e: KeyboardEvent) => unknown>;

export function useKeys(target: RefObject<HTMLElement | null>, map: Bindings) {
  const callback = (run: Bindings[string]) => (e: KeyboardEvent) => {
    if (e.isComposing || run(e) === false) return; // IME confirmation never acts (L154)
    e.preventDefault();
    e.stopPropagation();
  };
  useHotkeys(
    Object.entries(map).map(([hotkey, run]) => ({
      hotkey: hotkey as Hotkey,
      callback: callback(run),
    })),
    { target, preventDefault: false, stopPropagation: false, conflictBehavior: "allow" },
  );
}
