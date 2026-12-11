import { flushSync } from "react-dom";
import "./move.css";

/**
 * The frame's named moves (COHESION 17, re-derived at ub-frame from kit's Web Animations engine):
 * one change drawn as a view transition. A piece is one identity across moves, whatever element
 * draws it; only drawn pieces take a name, so a piece in a hidden layer never doubles one. The
 * root takes no snapshot and the transition layer takes no pointer, so the page stays live and
 * pressable under a move (move.css). Reduced motion and a browser without the API just commit.
 */
export type Move = "open" | "desk" | "find" | "unfold";
type Travel = "box" | "slide" | "reveal" | "fade";
type Arrival = PromiseLike<{ kind: "landed" | "stayed" }>;

/** `hidden` keeps the piece's layout (out of flow) and hides it by visibility, inert. */
export const piece = (id: string, o: { travel?: Travel; hidden?: boolean } = {}) => ({
  "data-piece": id,
  "data-piece-travel": o.travel ?? "box",
  ...(o.hidden && { "data-piece-hidden": "", inert: true, "aria-hidden": true }),
});

const name = () => {
  const seen = new Set<string>();
  for (const el of document.querySelectorAll<HTMLElement>("[data-piece]")) {
    const id = el.dataset.piece!.replace(/[^\w-]/g, "_");
    const on = el.checkVisibility({ visibilityProperty: true }) && !seen.has(id);
    el.style.viewTransitionName = on ? (seen.add(id), `pe-${id}`) : "";
    el.style.setProperty("view-transition-class", el.dataset.pieceTravel!);
  }
};

/** Run one change as one move; an arrival that stays draws nothing. Never throws. */
export async function move(kind: Move, change: () => void | Arrival) {
  const root = document.documentElement;
  if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches)
    return void (await Promise.resolve(flushSync(change)).then(null, () => {}));
  root.dataset.move = kind;
  name();
  const t = document.startViewTransition(async () => {
    const arrival = await Promise.resolve(flushSync(change)).then(null, () => undefined);
    if (arrival?.kind === "stayed") t.skipTransition();
    name();
  });
  await t.finished.then(null, () => {});
  if (root.dataset.move === kind) delete root.dataset.move;
}
