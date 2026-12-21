import { useHotkeys, type Hotkey } from "@tanstack/react-hotkeys";
import type { RefObject } from "react";

export type Bindings = Record<string, (e: KeyboardEvent) => unknown>;

export const CONTROL = "button, a[href], input, select, textarea";

export function useListKeys(target: RefObject<HTMLElement | null>, map: Bindings) {
  const callback = (run: Bindings[string]) => (e: KeyboardEvent) => {
    const t = e.target as Element;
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
