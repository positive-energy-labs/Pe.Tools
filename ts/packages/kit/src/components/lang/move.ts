import { flushSync } from "react-dom";
import { boxTransform, flightPose, moved, revealFrames, type Rect, type Travel } from "./move-pose";

import "./motion.css";

export type { Travel } from "./move-pose";

/**
 * The house's one move primitive, on the Web Animations API. A move reads every piece where it is
 * drawn, lets the change commit, and flies each piece from that pose to its new box with
 * transform, opacity and clip-path only. The page stays live under a move: a press lands on what
 * is drawn, and a second move retargets every piece from where it is drawn. No view transition.
 */
export type Move = "open" | "desk" | "find" | "unfold";
export type MoveWay = "fore" | "back";
/** How a move ended: its pieces landed, a newer move took them over, or its change stayed. */
export type Landed = "landed" | "retargeted" | "stayed";
/** A navigation's landing, which settles in the commit's microtask checkpoint. */
type Arrival = PromiseLike<{ kind: "landed" | "stayed" }>;

export type PieceProps = {
  "data-piece": string;
  "data-piece-travel": Travel;
  "data-piece-shape"?: string;
  "data-piece-home"?: string;
  "data-piece-hidden"?: "";
  inert?: boolean;
  "aria-hidden"?: boolean;
};

/**
 * Spread onto the element that draws a piece: one identity across moves, whatever element draws
 * it. `hidden` hides by visibility, so the piece keeps its layout and a move can hold it drawn
 * while it leaves; it must be out of flow. Never hide a piece by the `hidden` attribute or
 * display:none (Tailwind's preflight makes `[hidden]` display:none !important, which no keyframe
 * outranks). `home` is the piece it rises out of and is laid back into; `shape` names its drawn
 * form, so a change of form fades its words in while its box travels.
 */
export function piece(
  id: string,
  {
    travel = "box",
    shape,
    home,
    hidden = false,
  }: { travel?: Travel; shape?: string; home?: string; hidden?: boolean } = {},
): PieceProps {
  return {
    "data-piece": id,
    "data-piece-travel": travel,
    "data-piece-shape": shape,
    "data-piece-home": home,
    ...(hidden && { "data-piece-hidden": "", inert: true, "aria-hidden": true }),
  };
}

type Seen = { el: HTMLElement; rect: Rect };
/** A running flight: the box it lands on, how it travels there, and a slide piece's own x shift. */
type Flight = { el: HTMLElement; last: Rect; travel: Travel; base: number };

const flights = new Map<string, Flight>();
let playing: ((ended: Landed) => void) | null = null;

/** Run one change as one move. Never throws. */
export async function move(
  name: Move,
  change: () => void | Arrival,
  { way }: { way?: MoveWay } = {},
): Promise<Landed> {
  // An engine without the Web Animations API (jsdom) commits the change and draws no move.
  const animates = typeof Element.prototype.animate === "function";
  const first = animates ? drawnNow() : new Map<string, Seen>();
  const arrival = flushSync(change);
  if (arrival) {
    const landing = await Promise.resolve(arrival).catch(() => ({ kind: "stayed" as const }));
    if (landing.kind === "stayed") return "stayed";
    // The change committed after the press: a piece a newer move set flying since is drawn by
    // its flight now, not where the press saw it.
    for (const [id, seen] of first) if (flying(id, seen.el)) seen.rect = poseOf(id, seen.el);
  }
  return animates ? play(name, way, first) : "landed";
}

/** Every drawn piece's pose now: a piece in flight from its flight, the rest from layout. */
function drawnNow(): Map<string, Seen> {
  const seen = new Map<string, Seen>();
  for (const [id, el] of drawnPieces()) seen.set(id, { el, rect: poseOf(id, el) });
  return seen;
}

function play(name: Move, way: MoveWay | undefined, first: Map<string, Seen>) {
  // Every commit plays: a newer move takes every piece over from where it is drawn.
  playing?.("retargeted");
  for (const flight of flights.values())
    for (const animation of flight.el.getAnimations({ subtree: true }))
      if (animation.id === TAG) animation.cancel();
  flights.clear();
  const root = document.documentElement;
  root.dataset.move = name;
  if (way) root.dataset.moveWay = way;
  else delete root.dataset.moveWay;

  const now = new Map(drawnPieces());
  const animations = reduced() ? arriveStill(now, first) : fly(name, now, first);
  return new Promise<Landed>((resolve) => {
    const end = (ended: Landed) => {
      if (playing !== end) return;
      playing = null;
      delete root.dataset.move;
      delete root.dataset.moveWay;
      resolve(ended);
    };
    playing = end;
    // A cancelled flight belongs to a newer move, which resolved this one already.
    void Promise.all(animations.map((animation) => animation.finished)).then(
      () => end("landed"),
      () => {},
    );
  });
}

/** Reduced motion draws no travel: an 80 ms opacity on each arriving piece. */
function arriveStill(now: Map<string, HTMLElement>, first: Map<string, Seen>) {
  return [...now]
    .filter(([id]) => !first.has(id))
    .map(([, el]) => el.animate({ opacity: [0, 1] }, { id: TAG, duration: 80, easing: "linear" }));
}

function fly(name: Move, now: Map<string, HTMLElement>, first: Map<string, Seen>) {
  const fromOf = (id: string, el: HTMLElement) =>
    first.get(id)?.rect ??
    (el.dataset.pieceHome ? first.get(el.dataset.pieceHome)?.rect : undefined);
  // Arrivals travel from their old pose; a departure laid into its home travels to that home.
  const longest = Math.max(
    0,
    ...[...now].map(([id, el]) => {
      const from = fromOf(id, el);
      return from ? travelled(from, rectOf(el)) : 0;
    }),
    ...[...first].map(([id, { el, rect }]) => {
      const home = el.dataset.pieceHome ? now.get(el.dataset.pieceHome) : undefined;
      return !now.has(id) && el.isConnected && "pieceHidden" in el.dataset && home
        ? travelled(rect, rectOf(home))
        : 0;
    }),
  );
  const duration = durationOf(name, longest);
  const timing: KeyframeAnimationOptions = {
    id: TAG,
    duration,
    easing: token("--ease-settle") || "ease-out",
    fill: "backwards",
  };
  const animations: Animation[] = [];
  const run = (el: Element, keyframes: PropertyIndexedKeyframes, options = {}) =>
    animations.push(el.animate(keyframes, { ...timing, ...options }));

  for (const [id, el] of now) {
    const travel = travelOf(el);
    const last = rectOf(el);
    const was = first.get(id);
    const from = fromOf(id, el);
    if (!from || last.w < 1 || last.h < 1) {
      if (was) continue; // Nothing to draw it from: it holds its new box.
      // A piece with no old pose and no home enters from its move's pose.
      run(
        el,
        { opacity: [0, 1], translate: [token("--piece-enter", el) || "0 0", "0 0"] },
        { delay: duration * 0.35, duration: duration * 0.65 },
      );
      flights.set(id, { el, last, travel: "fade", base: 0 });
      continue;
    }
    // A fade piece only arrives and leaves; one that is already drawn holds its new box.
    if (travel === "fade" ? was !== undefined : !moved(from, last)) continue;
    let base = 0;
    if (travel === "fade") run(el, { opacity: [0, 1] });
    else if (travel === "reveal") {
      // Not a growing clip-path: Chrome hit-tests a running composited clip-path flight at its
      // first keyframe, not where it is drawn, so its content could not be pressed until it
      // landed. The box grows out of its home under a held clip, and every child is drawn still
      // by the inverse: the same picture, on transforms the hit test follows.
      const children = boxesIn(el).map((child) => {
        const at = rectOf(child);
        return { child, corner: `${last.x - at.x}px ${last.y - at.y}px` };
      });
      const { box, content } = revealFrames(from, last);
      run(el, { transformOrigin: ["0 0", "0 0"], transform: box, clipPath: [INSET, INSET] });
      children.forEach(({ child, corner }) =>
        run(child, { transformOrigin: [corner, corner], transform: content }),
      );
    } else if (travel === "slide") {
      // The slide composes onto the piece's own transform, which the commit may have changed.
      const own = getComputedStyle(el).transform;
      const rest = own === "none" ? "" : own;
      base = matrixOf(own).e;
      run(el, {
        transform: [`translate(${from.x - last.x}px, 0px) ${rest}`, `translate(0px, 0px) ${rest}`],
      });
    } else {
      run(el, {
        transformOrigin: ["0 0", "0 0"],
        transform: [boxTransform(from, last), "translate(0px, 0px) scale(1, 1)"],
      });
      if (was && was.el.dataset.pieceShape !== el.dataset.pieceShape)
        for (const child of el.children)
          run(child, { opacity: [0, 0, 1], offset: [0, 0.35, 1] }, { easing: "linear" });
    }
    flights.set(id, { el, last, travel, base });
  }

  // A piece that left by `piece({ hidden })` is still laid out: hold it drawn for the move,
  // never a clone, so a canvas in it keeps its picture. One with a home is laid back into its
  // home's new box; the rest leave to their move's pose. A piece React unmounted, or whose content
  // `<Activity>` hid, cannot be drawn and does not animate out.
  for (const [id, { el, rect }] of first) {
    if (now.has(id) || !el.isConnected || !("pieceHidden" in el.dataset)) continue;
    const home = el.dataset.pieceHome ? now.get(el.dataset.pieceHome) : undefined;
    // It flies from where it was drawn; its box is where `visibility` kept its layout.
    const box = rectOf(el);
    const keep = {
      visibility: ["visible", "visible"],
      transformOrigin: ["0 0", "0 0"],
      transform: [boxTransform(rect, box), boxTransform(home ? rectOf(home) : rect, box)],
    };
    if (home) {
      // Held above its home while it is laid into it.
      run(el, { ...keep, zIndex: ["6", "6"] }, { fill: "none" });
      run(el, { opacity: [1, 1, 0], offset: [0, 0.55, 1] }, { fill: "none" });
    } else
      run(
        el,
        { ...keep, opacity: [1, 0], translate: ["0 0", token("--piece-leave", el) || "0 0"] },
        { duration: duration * 0.55, fill: "none" },
      );
  }
  return animations;
}

/** How long a move takes: its token, or for a move with a rate (`--move-<name>-rate`, ms per
 *  square-root pixel), that token as the floor stretched by the square root of the move's longest
 *  travel, up to its ceiling. A long travel takes longer without being slow when it is short. */
const durationOf = (name: Move, travel: number) => {
  const floor = msOf(token(`--move-${name}`)) || 240;
  const rate = parseFloat(token(`--move-${name}-rate`));
  if (!rate) return floor;
  const ceiling = Math.max(floor, msOf(token(`--move-${name}-ceiling`)));
  return Math.min(ceiling, Math.max(floor, rate * Math.sqrt(travel)));
};
const msOf = (value: string) => (parseFloat(value) || 0) * (value.endsWith("ms") ? 1 : 1000);
/** The farthest any edge of a piece travels. */
const travelled = (from: Rect, to: Rect) =>
  Math.max(
    Math.abs(from.x - to.x),
    Math.abs(from.y - to.y),
    Math.abs(from.x + from.w - to.x - to.w),
    Math.abs(from.y + from.h - to.y - to.h),
  );

const TAG = "pe-move";
const INSET = "inset(0px)";
const pieces = () => [...document.querySelectorAll<HTMLElement>("[data-piece]")];
const drawn = (el: HTMLElement) => el.checkVisibility({ visibilityProperty: true });
const drawnPieces = () =>
  pieces().flatMap((el) => {
    const id = el.dataset.piece;
    return id === undefined || !drawn(el) ? [] : [[id, el] as const];
  });
const travelOf = (el: HTMLElement): Travel => {
  const travel = el.dataset.pieceTravel;
  return travel === "fade" || travel === "reveal" || travel === "slide" ? travel : "box";
};
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const token = (name: string, el: Element = document.documentElement) =>
  getComputedStyle(el).getPropertyValue(name).trim();
const rectOf = (el: Element): Rect => {
  const { left, top, width, height } = el.getBoundingClientRect();
  return { x: left, y: top, w: width, h: height };
};
const matrixOf = (transform: string) =>
  new DOMMatrixReadOnly(transform === "none" ? undefined : transform);

/** The boxes a piece's content is drawn in: its children, and through a child that draws no box
 *  (display: contents, as a pane's content wrapper is) its children. ponytail: text directly in
 *  a reveal piece or a contents wrapper is not held still; no reveal piece has any (build-3-4b
 *  census), and a piece that is a direct child of a reveal piece would trade its counter for its
 *  own flight; none is. */
const boxesIn = (el: Element): Element[] =>
  [...el.children].flatMap((child) =>
    getComputedStyle(child).display === "contents" ? boxesIn(child) : [child],
  );

/** A flight counts only while it runs: a landed piece is where its box is. */
function flying(id: string, el: HTMLElement) {
  const flight = flights.get(id);
  return flight?.el === el &&
    el
      .getAnimations()
      .some((animation) => animation.id === TAG && animation.playState === "running")
    ? flight
    : undefined;
}

/** Where a piece is drawn now. A piece in flight is drawn at its landing box moved by the flight's
 *  current transform, which stays true after a commit moved its box. */
function poseOf(id: string, el: HTMLElement): Rect {
  const flight = flying(id, el);
  if (!flight) return rectOf(el);
  return flightPose(flight.travel, flight.last, {
    matrix: matrixOf(getComputedStyle(el).transform),
    base: flight.base,
  });
}
