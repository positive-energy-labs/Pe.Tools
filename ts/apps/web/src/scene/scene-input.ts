import { viewportCodec } from "@pe/host-contracts/agent";
import { revitTarget } from "@pe/web-kernel/revit/element-target";
import type { useNativeObservation } from "@pe/web-kernel/revit/observation";
import { fitDistance, type OrbitViewport } from "@pe/web-kernel/scene/orbit";
import { samePlane, type PlaneAxis, type PlaneViewport } from "@pe/web-kernel/scene/plane";
import type { Project, Size } from "@pe/web-kernel/scene/projection";
import type { Bounds, IssueTarget, SceneInstance } from "@pe/web-kernel/scene/types";
import { useEffect, useState, type RefObject } from "react";
import type { LiveOrbit, OrbitGesture } from "./live-orbit";
import { isClick } from "./picking";
import type { SceneRenderer } from "./renderer";
import type { PointerHover } from "./scene-attention";
import { sceneTarget } from "./scene-target";

const REVIT_TARGET_ATTRS = Object.keys(revitTarget([0], [{ elementId: 0 }])) as (keyof ReturnType<
  typeof revitTarget
>)[];

export function clearTargetAttrs(canvas: HTMLCanvasElement | undefined) {
  if (!canvas) return;
  for (const name of REVIT_TARGET_ATTRS) canvas.removeAttribute(name);
}

export function useHeldKey(key: string) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const typing = (e: KeyboardEvent) =>
      e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
    const down = (e: KeyboardEvent) => {
      if (e.key === key && !e.repeat && !typing(e) && !e.ctrlKey && !e.metaKey) setHeld(true);
    };
    const up = (e: KeyboardEvent) => e.key === key && setHeld(false);
    const off = () => setHeld(false);
    addEventListener("keydown", down);
    addEventListener("keyup", up);
    addEventListener("blur", off);
    return () => {
      removeEventListener("keydown", down);
      removeEventListener("keyup", up);
      removeEventListener("blur", off);
    };
  }, [key]);
  return held;
}

export type PreviousView = {
  orbit: LiveOrbit;
  bounds: Bounds;
  viewport: OrbitViewport;
  plane: PlaneViewport | null;
};

export type SceneInputLatest = {
  orbit: LiveOrbit;
  plane?: { axis: PlaneAxis; viewport: PlaneViewport } | null;
  onPlane?: (next: PlaneViewport) => void;
  observation: ReturnType<typeof useNativeObservation>;
  onHover: (id: number | null) => void;
  onIssueHover?: (target: IssueTarget | null) => void;
  onIssuePick?: (target: IssueTarget, event: MouseEvent) => void;
  onPick?: (instance: SceneInstance | null, event: MouseEvent) => void;
  onDoubleClick?: (instance: SceneInstance | null, event: MouseEvent) => void;
  onProject?: (project: Project, size: Size, moving: boolean) => void;
  pickingEnabled?: boolean;
};

/**
 * Binds live orbit/plane gesture publication, pointer hover/click/double-click/context-menu
 * arbitration, and viewport recovery to a mounted `SceneRenderer`.
 */
export function bindSceneInput(opts: {
  renderer: SceneRenderer;
  initialBounds: Bounds;
  wheelHost: HTMLElement;
  orbit: LiveOrbit;
  latest: RefObject<SceneInputLatest>;
  isFocusLive: () => boolean;
  pointerHover: RefObject<PointerHover>;
  previousView: RefObject<PreviousView | null>;
  publishedPlane: RefObject<PlaneViewport | null>;
  gesturing: RefObject<boolean>;
}): () => void {
  const {
    renderer: r,
    initialBounds,
    wheelHost,
    orbit,
    latest,
    isFocusLive,
    pointerHover,
    previousView,
    publishedPlane,
    gesturing,
  } = opts;

  r.setOnFrame(
    (project, size) =>
      isFocusLive() && latest.current.onProject?.(project, size, gesturing.current),
  );
  const { canvas, moves } = r;
  const prev = previousView.current;
  previousView.current = null;
  const incoming = orbit.read();
  if (
    prev?.orbit === orbit &&
    incoming &&
    viewportCodec.encode(incoming) === viewportCodec.encode(prev.viewport)
  ) {
    const kept = {
      ...incoming,
      zoom: (incoming.zoom * fitDistance(initialBounds)) / fitDistance(prev.bounds),
    };
    r.recoverViewport(
      kept,
      latest.current.plane && prev.plane && samePlane(latest.current.plane.viewport, prev.plane)
        ? latest.current.plane
        : null,
    );
    orbit.restore(kept);
  }

  const unconstrain = orbit.constrain(r.limitViewport);
  const boundsChanged = ({ settled }: { settled: boolean }) => {
    orbit.notify();
    const pose = orbit.read();
    if (!settled) return;
    const p = r.plane();
    if (p) {
      publishedPlane.current = p;
      latest.current.onPlane?.(p);
    } else if (pose) orbit.move(pose);
  };
  moves.addEventListener("bounds", boundsChanged);

  let token: OrbitGesture | null = null;
  let applying = false;
  const follow = () => {
    if (!isFocusLive() || orbit.owns(token)) return;
    const pose = orbit.read();
    if (!pose || viewportCodec.encode(r.viewport()) === viewportCodec.encode(pose)) return;
    applying = true;
    r.setViewport(pose);
    applying = false;
  };
  const unfollow = orbit.subscribe(follow);
  follow();

  const change = () => {
    if (applying || r.plane()) return;
    if (orbit.owns(token)) orbit.preview(token, r.viewport());
    else follow();
  };
  const start = () => {
    gesturing.current = true;
    if (!r.plane() && !orbit.owns(token)) token = orbit.begin(...r.gestureSize());
  };
  let wheelEnd: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    if (wheelEnd !== undefined || !gesturing.current) return;
    gesturing.current = false;
    const p = r.plane();
    if (p) {
      const want = latest.current.plane?.viewport;
      if (!want || !samePlane(p, want)) {
        publishedPlane.current = p;
        latest.current.onPlane?.(p);
      }
    } else {
      orbit.end(token);
      token = null;
    }
    orbit.notify();
    r.reportFrame();
  };
  const wheel = () => {
    clearTimeout(wheelEnd);
    wheelEnd = setTimeout(() => {
      wheelEnd = undefined;
      end();
    }, 150);
  };
  const interruptWheel = () => {
    clearTimeout(wheelEnd);
    wheelEnd = undefined;
  };

  let hover = 0;
  /** Each aim supersedes the ones before it: a slow read never lands on a newer pointer. */
  let aimed = 0;
  let over: PointerEvent | null = null;
  let down: { x: number; y: number; button: number } | null = null;
  const pointers = new Set<number>();
  let multiPointer = false;

  const cancel = () => {
    interruptWheel();
    pointers.clear();
    orbit.cancel(token);
    token = null;
    gesturing.current = false;
  };
  const pointerLeave = () => {
    over = null;
    aimed++;
    pointerHover.current = null;
    latest.current.onHover(null);
    latest.current.onIssueHover?.(null);
    delete canvas.dataset.issue;
    canvas.style.cursor = "";
    r.reach(null);
    r.hoverElement(null);
    clearTargetAttrs(canvas);
  };
  /** `now` answers within the event (a context menu decides on it); a moving pointer reads
   * the element without waiting on the GPU and applies it when the read lands. */
  const aim = (at: PointerEvent | MouseEvent, now = false) => {
    if (latest.current.pickingEnabled === false || !isFocusLive()) return pointerLeave();
    const issue = r.pickIssue(at);
    latest.current.onIssueHover?.(issue);
    if (issue) canvas.dataset.issue = issue.key;
    else delete canvas.dataset.issue;
    canvas.style.cursor = issue ? "pointer" : "";
    r.reach(issue ? null : at);
    const turn = ++aimed;
    if (now) return aimAt(issue, r.pickElement(at));
    void r.pickElementSoon(at).then((instance) => {
      if (turn === aimed) aimAt(issue, instance);
    });
  };
  const aimAt = (issue: IssueTarget | null, instance: SceneInstance | null) => {
    pointerHover.current =
      issue || !instance ? null : { revitId: instance.revitId, key: instance.key };
    if (!issue) latest.current.onHover(instance?.revitId ?? null);
    r.hoverElement(issue ? null : (instance?.key ?? null));
    const target = instance ? sceneTarget(latest.current.observation, instance) : null;
    const attributes: Partial<Record<(typeof REVIT_TARGET_ATTRS)[number], string>> = target
      ? revitTarget(target.ids, target.refs)
      : {};
    for (const name of REVIT_TARGET_ATTRS) {
      const value = attributes[name];
      if (value === undefined) canvas.removeAttribute(name);
      else canvas.setAttribute(name, value);
    }
  };
  const pointerMove = (event: PointerEvent) => {
    if (event.buttons) return;
    over = event;
    hover ||= requestAnimationFrame(() => ((hover = 0), over && aim(over)));
  };
  const pointerDown = (event: PointerEvent) => {
    if (!pointers.size) multiPointer = false;
    pointers.add(event.pointerId);
    multiPointer ||= pointers.size > 1;
    down = { x: event.clientX, y: event.clientY, button: event.button };
  };
  const pointerUp = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    if (!pointers.size && !multiPointer && down && isClick(down, event)) orbit.cancel(token);
  };
  const click = (event: MouseEvent) => {
    if (latest.current.pickingEnabled === false || !isFocusLive()) return;
    if (event.button !== 0 || down?.button !== 0 || !isClick(down, event)) return;
    const issue = r.pickIssue(event);
    if (issue && latest.current.onIssuePick) return latest.current.onIssuePick(issue, event);
    latest.current.onPick?.(r.pickElement(event), event);
  };
  const doubleClick = (event: MouseEvent) => {
    if (latest.current.pickingEnabled === false || !isFocusLive()) return;
    latest.current.onDoubleClick?.(r.pickElement(event), event);
  };
  const contextMenu = (event: MouseEvent) => {
    if (down?.button !== 2 || !isClick(down, event)) return event.preventDefault();
    aim(event, true);
    if (!REVIT_TARGET_ATTRS.some((name) => canvas.hasAttribute(name))) event.preventDefault();
  };

  wheelHost.addEventListener("wheel", wheel, { capture: true, passive: true });
  canvas.addEventListener("pointerdown", interruptWheel, true);
  canvas.addEventListener("pointercancel", cancel, true);
  moves.addEventListener("start", start);
  moves.addEventListener("change", change);
  moves.addEventListener("end", end);
  canvas.addEventListener("pointermove", pointerMove);
  canvas.addEventListener("pointerleave", pointerLeave);
  canvas.addEventListener("pointerdown", pointerDown, true);
  canvas.addEventListener("pointerup", pointerUp, true);
  canvas.addEventListener("click", click);
  canvas.addEventListener("contextmenu", contextMenu);
  canvas.addEventListener("dblclick", doubleClick);

  return () => {
    clearTimeout(wheelEnd);
    cancelAnimationFrame(hover);
    aimed++;
    wheelHost.removeEventListener("wheel", wheel, true);
    canvas.removeEventListener("pointerdown", interruptWheel, true);
    canvas.removeEventListener("pointercancel", cancel, true);
    canvas.removeEventListener("pointermove", pointerMove);
    canvas.removeEventListener("pointerleave", pointerLeave);
    canvas.removeEventListener("pointerdown", pointerDown, true);
    canvas.removeEventListener("pointerup", pointerUp, true);
    canvas.removeEventListener("click", click);
    canvas.removeEventListener("contextmenu", contextMenu);
    canvas.removeEventListener("dblclick", doubleClick);
    unfollow();
    moves.removeEventListener("bounds", boundsChanged);
    moves.removeEventListener("start", start);
    moves.removeEventListener("change", change);
    moves.removeEventListener("end", end);
    if (over) latest.current.onHover(null);
    orbit.cancel(token);
    previousView.current = {
      orbit,
      bounds: r.frameBounds(),
      viewport: r.viewport(),
      plane: r.plane(),
    };
    unconstrain();
    publishedPlane.current = null;
    gesturing.current = false;
  };
}
