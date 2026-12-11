/**
 * The one key door for `list/` (SPEC rows 8–16, L555, L575): every binding goes through
 * `@tanstack/react-hotkeys` scoped to a DOM target. Nothing else in this family listens for keys.
 */
import { useHotkeys, type Hotkey } from "@tanstack/react-hotkeys";
import type { RefObject } from "react";

/** A binding returns `false` to let the key through (native default, propagation); otherwise it is consumed. */
export type Bindings = Record<string, (e: KeyboardEvent) => unknown>;

/** A control a row may embed; its own Enter and Space press it, never the row. */
export const CONTROL = "button, a[href], input, select, textarea";

export function useListKeys(target: RefObject<HTMLElement | null>, map: Bindings) {
  const callback = (run: Bindings[string]) => (e: KeyboardEvent) => {
    const t = e.target as Element; // IME confirmation never acts (L154)
    const pressed = t !== target.current && /^(Enter| )$/.test(e.key) && t.matches(CONTROL);
    if (e.isComposing || pressed || run(e) === false) return;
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
