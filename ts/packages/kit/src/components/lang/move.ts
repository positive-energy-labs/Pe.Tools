import type { CSSProperties } from "react";
import { flushSync } from "react-dom";

import "./motion.css";

/** Run one named visual transition around a synchronous change. */
export type Move = "open" | "desk" | "stack" | "unfold" | "find" | "drawer" | "leaf";
/** Which way a two-way move goes. `drawer`: fore rises a sheet from the desk's foot, back lays it
 *  down again. `leaf`: fore brings a later sibling in from the right, back an earlier one from the
 *  left. Vertical means depth; horizontal means order among siblings. */
export type MoveWay = "fore" | "back";

/** The groups a move animates. A Place keeps one name as a card, a page and a lip, so the browser
 *  morphs it; the line is the fixed point of every move and never travels. */
export const moveGroup = {
  line: "pe-line",
  desk: "pe-desk",
  find: "pe-find",
  /** A control panel page's sheet (and the tape beside it): what `drawer` raises and `leaf` turns. */
  sheet: "pe-sheet",
  /** The Desk page's boards: the ground a `drawer` sheet rises over and is laid back onto. */
  boards: "pe-boards",
  place: (id: string) => `pe-place-${safe(id)}`,
  ear: (id: string) => `pe-ear-${safe(id)}`,
} as const;

/** The style that names a Place's group (`view-transition-class: place` lets a move style every
 *  Place at once). */
export const placeMove = (
  id?: string | null,
): (CSSProperties & { viewTransitionClass: string }) | undefined =>
  id ? { viewTransitionName: moveGroup.place(id), viewTransitionClass: "place" } : undefined;

/** Name the pane ear through a fold. */
export const earMove = (id: string): CSSProperties => ({ viewTransitionName: moveGroup.ear(id) });

let active: ViewTransition | null = null;

export function move(
  name: Move,
  change: () => void,
  { settle = false, way }: { settle?: boolean; way?: MoveWay } = {},
) {
  const root = document.documentElement;
  if (!document.startViewTransition) return change();
  root.dataset.move = name;
  if (way) root.dataset.moveWay = way;
  else delete root.dataset.moveWay;
  const moving = document.startViewTransition(async () => {
    flushSync(change);
    if (settle) await settled();
  });
  active = moving;
  const clear = () => {
    if (active !== moving) return;
    active = null;
    delete root.dataset.move;
    delete root.dataset.moveWay;
  };
  // A newer move can skip the animation while the previous update still settles.
  void moving.ready.catch(() => {});
  void moving.finished.then(clear, clear);
}

// ponytail: a routed change commits after the press, so the new picture is taken once the DOM goes
// quiet for 48 ms, capped at 300 ms (a streaming reading never goes quiet). A router-level
// `viewTransition` hook replaces this if the shell's navigation ever exposes one.
const settled = () =>
  new Promise<void>((done) => {
    const end = () => (watch.disconnect(), clearTimeout(quiet), clearTimeout(cap), done());
    let quiet = setTimeout(end, 48);
    const cap = setTimeout(end, 300);
    const watch = new MutationObserver(() => (clearTimeout(quiet), (quiet = setTimeout(end, 48))));
    watch.observe(document.body, { subtree: true, childList: true });
  });

const safe = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_");
