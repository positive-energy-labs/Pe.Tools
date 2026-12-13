/**
 * Labels that stay on their elements while the camera moves. The overlay is laid out by React for
 * a settled camera (caption placement is a layout problem, far too heavy per frame). While the
 * camera moves, each anchored piece slides by its anchor's screen travel through a CSS transform,
 * outside React; when the camera settles, the overlay is laid out afresh and the travel is dropped.
 *
 * The overlay names no anchors, so they are learned: the projector it is given is wrapped to
 * remember every world point it placed and where. A piece placed by one point (a caption with its
 * leader, a node glyph, a pin) follows that point. Linework baked from many points (a centreline
 * path) cannot follow by one translation, so it fades for the move.
 */
import type { Project } from "@pe/web-kernel/scene/projection";

type Anchor = { world: readonly number[]; x: number; y: number };
type Found = { anchor: Anchor; distance: number };
type Piece = { node: SVGElement; anchor: Anchor; base: string };
type Drawn = HTMLElement | SVGElement;

const CELL = 32;
const cellOf = (x: number, y: number) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;

/** The projected points of one settled camera, bucketed by screen cell for nearest lookups. */
function anchorField() {
  const cells = new Map<string, Anchor[]>();
  const all: Anchor[] = [];
  const seen = new Set<number>();
  const nearer = (x: number, y: number, among: readonly Anchor[], best: Found | null) => {
    for (const anchor of among) {
      const distance = Math.hypot(anchor.x - x, anchor.y - y);
      if (!best || distance < best.distance) best = { anchor, distance };
    }
    return best;
  };
  return {
    add(world: readonly number[], x: number, y: number) {
      // The overlay re-projects the same points whenever it re-renders: keep each once.
      const id =
        Math.imul(Math.round(world[0]! * 256), 73856093) ^
        Math.imul(Math.round(world[1]! * 256), 19349663) ^
        Math.imul(Math.round(world[2]! * 256), 83492791);
      if (seen.has(id)) return;
      seen.add(id);
      const anchor = { world, x, y };
      all.push(anchor);
      const key = cellOf(x, y);
      const cell = cells.get(key);
      if (cell) cell.push(anchor);
      else cells.set(key, [anchor]);
    },
    /** The anchor nearest a screen point: its own cell and the ring around it, where a placed
     * piece's anchor nearly always is; a piece laid out far from everything scans them all. */
    nearest(x: number, y: number): Found | null {
      const cx = Math.floor(x / CELL),
        cy = Math.floor(y / CELL);
      let best: Found | null = null;
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++)
          best = nearer(x, y, cells.get(`${cx + dx},${cy + dy}`) ?? [], best);
      // Anything outside the ring is at least one cell away: a nearer hit inside it stands.
      return best && best.distance <= CELL ? best : nearer(x, y, all, null);
    },
  };
}

const number = (node: Element, name: string) => Number(node.getAttribute(name) ?? NaN);
/** Screen points a piece was drawn from: its own placement, its leader ends, its text origin. */
function drawnPoints(node: SVGElement): [number, number][] {
  const placement = (of: Element) =>
    (of as SVGGraphicsElement).transform?.baseVal.consolidate()?.matrix;
  // A placed piece is drawn in its own coordinates: only its placement is a screen point.
  const own = placement(node);
  if (own) return [[own.e, own.f]];
  const out: [number, number][] = [];
  for (const part of [node, ...node.querySelectorAll("line, path, circle, text, [transform]")]) {
    // Inside a placed child the numbers are local, not screen points.
    if (part.parentElement?.closest("[transform]")) continue;
    const placed = placement(part);
    if (placed) out.push([placed.e, placed.f]);
    else if (part.tagName === "line")
      out.push([number(part, "x1"), number(part, "y1")], [number(part, "x2"), number(part, "y2")]);
    else if (part.tagName === "circle") out.push([number(part, "cx"), number(part, "cy")]);
    else if (part.tagName === "text") out.push([number(part, "x"), number(part, "y")]);
    else if (part.tagName === "path") {
      const pairs = [...(part.getAttribute("d") ?? "").matchAll(/(-?[\d.]+)[ ,](-?[\d.]+)/g)];
      for (const pair of [pairs[0], pairs.at(-1)])
        if (pair) out.push([Number(pair[1]), Number(pair[2])]);
    }
  }
  return out.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
}

export function createStickyLabels() {
  let field = anchorField();
  let moving: { pieces: Piece[]; faded: Drawn[] } | null = null;

  /** A piece placed by one point follows it; linework from many points fades; a group of
   * several pieces is walked. Only SVG is anchored: other overlay children fade whole. */
  const sort = (node: Element, pieces: Piece[], faded: Drawn[]) => {
    if (!(node instanceof SVGElement)) return;
    const placed = node.hasAttribute("transform");
    const texts = node.tagName === "text" ? 1 : node.querySelectorAll("text").length;
    if (!placed && texts !== 1) {
      if (texts === 0 && !node.querySelector("[transform]")) faded.push(node);
      else for (const child of node.children) sort(child, pieces, faded);
      return;
    }
    let match: Found | null = null;
    for (const [x, y] of drawnPoints(node)) {
      const near = field.nearest(x, y);
      if (near && (!match || near.distance < match.distance)) match = near;
    }
    if (!match) return void faded.push(node);
    // A CSS transform replaces the element's transform attribute, so carry the attribute along.
    const own = (node as SVGGraphicsElement).transform?.baseVal.consolidate()?.matrix;
    pieces.push({
      node,
      anchor: match.anchor,
      base: own ? ` matrix(${own.a},${own.b},${own.c},${own.d},${own.e},${own.f})` : "",
    });
  };

  return {
    /** Wrap the settled camera's projector so it remembers what the overlay placed where. */
    record(project: Project): Project {
      const anchors = (field = anchorField());
      const recording: Project = (point) => {
        const at = project(point);
        if (at) anchors.add(point, at[0], at[1]);
        return at;
      };
      if (project.lines) recording.lines = project.lines;
      return recording;
    },
    /** One moving frame: slide every anchored piece under `host` to where its anchor is now. */
    follow(host: Element | null, project: Project) {
      if (!host) return;
      if (!moving) {
        moving = { pieces: [], faded: [] };
        for (const child of host.children)
          if (child instanceof SVGSVGElement)
            for (const part of child.children) sort(part, moving.pieces, moving.faded);
          else if (child instanceof HTMLElement || child instanceof SVGElement)
            moving.faded.push(child);
        for (const node of moving.faded) {
          node.style.transition = "opacity var(--motion-release)";
          node.style.opacity = "0";
        }
      }
      for (const { node, anchor, base } of moving.pieces) {
        const at = project(anchor.world);
        // Behind the camera: there is nowhere on screen to stand.
        node.style.visibility = at ? "" : "hidden";
        if (at)
          node.style.transform = `translate(${at[0] - anchor.x}px,${at[1] - anchor.y}px)${base}`;
      }
    },
    /** The overlay was laid out for a settled camera: every piece is back where React put it. */
    settle() {
      if (!moving) return;
      for (const { node } of moving.pieces) {
        node.style.transform = "";
        node.style.visibility = "";
      }
      for (const node of moving.faded) node.style.opacity = "";
      moving = null;
    },
  };
}
