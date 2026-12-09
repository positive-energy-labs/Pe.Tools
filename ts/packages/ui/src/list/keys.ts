/**
 * The one key door for `list/` (SPEC rows 8–16, L555, L575): every binding goes through
 * `@tanstack/react-hotkeys` scoped to a DOM target. Nothing else in this family listens for keys.
 */
import { useHotkeys } from "@tanstack/react-hotkeys";
import type { Hotkey } from "@tanstack/react-hotkeys";
import type { Collection } from "./collection.ts";

/** A binding returns `false` to let the key through (native default, propagation); otherwise it is consumed. */
export type Bindings = Record<string, (e: KeyboardEvent) => boolean | void>;

export function useKeys(target: () => HTMLElement | null | undefined, map: Bindings) {
  useHotkeys(
    Object.entries(map).map(([hotkey, run]) => ({
      hotkey: hotkey as Hotkey,
      callback: (e: KeyboardEvent) => {
        if (e.isComposing || run(e) === false) return; // IME confirmation never acts (L154)
        e.preventDefault();
        e.stopPropagation();
      },
    })),
    {
      target: { get current() { return target() ?? null; } }, // prettier-ignore
      preventDefault: false,
      stopPropagation: false,
      conflictBehavior: "allow",
    },
  );
}

/** Row navigation on a face root. Escape is not bound: on the rows it propagates to the overlay or pane. */
export function useRowKeys<T>(
  of: Collection<T>,
  root: () => HTMLElement | null,
  page: () => number,
  extra: Bindings = {},
  cols = 1,
) {
  const at = of.view[of.index.get(of.cursor ?? "") ?? -1];
  const side = (d: 1 | -1) => () => {
    if (at?.kind === "head") return at.open === d > 0 ? false : of.toggle(at.node.key);
    if (cols < 2) return false;
    of.setCursor(of.cursor, Math.max(0, Math.min(cols - 1, of.col + d)));
  };
  useKeys(root, {
    ArrowDown: () => of.move(1),
    ArrowUp: () => of.move(-1),
    PageDown: () => of.move(page()),
    PageUp: () => of.move(-page()),
    Home: () => of.move(-Infinity),
    End: () => of.move(Infinity),
    ArrowRight: side(1),
    ArrowLeft: side(-1),
    Enter: () => (at?.kind === "head" ? of.toggle(at.node.key) : at ? of.pick(at.node.key) : false),
    Space: () => (at && of.input.selection === "many" ? of.flip(at.node.key) : false),
    ...extra,
  });
}
