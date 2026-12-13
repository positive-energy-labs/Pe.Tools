/**
 * The one 3D renderer mount in the web app. Owns WebGL renderer lifecycle, async worker
 * preparation/staging, live orbit/pointer/wheel bindings, and prop synchronization.
 */
import { RegistryContext } from "@effect/atom-react";
import { viewportCodec } from "@pe/host-contracts/agent";
import { useBusy } from "@pe/ui/pane";
import { AttentionDocument, setHovered } from "@pe/web-kernel/attention";
import { useElementIndex } from "@pe/web-kernel/element-index";
import { revitTarget } from "@pe/web-kernel/revit/element-target";
import { subscribe as knobsChanged } from "@pe/web-kernel/knobs/knobs";
import { RevitTarget, useNativeObservation } from "@pe/web-kernel/revit/observation";
import { LOOK } from "@pe/web-kernel/scene/grounds";
import { fitDistance, type OrbitViewport } from "@pe/web-kernel/scene/orbit";
import { samePlane, type PlaneAxis, type PlaneViewport } from "@pe/web-kernel/scene/plane";
import type { Project, Ray, Size } from "@pe/web-kernel/scene/projection";
import {
  SceneMeshes,
  type Bounds,
  type ClipVolume,
  type ColourMode,
  type ContextMode,
  type IssueTarget,
  type Kinds,
  type Layer3D,
  type PaintOf,
  type Pick,
  type SceneInstance,
} from "@pe/web-kernel/scene/types";
import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { browserAddress } from "#/route/url";
import { useLitElements, type HoverGroup } from "./lit-elements";
import type { LiveOrbit, OrbitGesture } from "./live-orbit";
import { isClick } from "./picking";
import { prepareScene } from "./preparation";
import { presetLook, type ScenePreset } from "./presets";
import { createRenderer, type SceneRenderer } from "./renderer";
import { samePlan, scenePlan, type ScenePlan } from "./scene-plan";
import { sceneTarget } from "./scene-target";

export type Scene3DProps = {
  readout: ReactNode;
  meshes: SceneMeshes | null;
  focusMeshes?: SceneMeshes | null;
  orbit: LiveOrbit;
  orbitPivot?: readonly number[] | null;
  wheelHost?: HTMLElement | null;
  plane?: { axis: PlaneAxis; viewport: PlaneViewport } | null;
  onPlane?: (next: PlaneViewport) => void;
  thumbs?: Partial<Record<PlaneAxis, HTMLCanvasElement | null>>;
  selected?: ReadonlySet<string>;
  lit?: ReadonlySet<string>;
  /** Hovering a subject also lights these elements (its section). */
  hoverGroup?: HoverGroup;
  hidden?: ReadonlySet<string>;
  isolated?: ReadonlySet<string> | null;
  paintOf?: PaintOf;
  contextMode?: ContextMode;
  colour?: ColourMode;
  kinds?: Kinds;
  preset?: ScenePreset;
  layers?: readonly Layer3D[];
  hoveredIssue?: string | null;
  focusedIssue?: string | null;
  onIssueHover?: (target: IssueTarget | null) => void;
  onIssuePick?: (target: IssueTarget, event: MouseEvent) => void;
  pickingEnabled?: boolean;
  contextRadiusFt?: number;
  onPick?: (pick: Pick | null, event: MouseEvent) => void;
  onDoubleClick?: (pick: Pick | null, event: MouseEvent) => void;
  clipVolume?: ClipVolume | null;
  onProject?: (project: Project, size: Size, ray: Ray, moving: boolean) => void;
  still?: { current: (() => Promise<Blob>) | null };
  className?: string;
  children?: ReactNode;
};

const ATTRS = Object.keys(revitTarget([0], [{ elementId: 0 }])) as (keyof ReturnType<
  typeof revitTarget
>)[];
const NO_KINDS: Kinds = {};

type SceneRequest = { focus: ScenePlan; context: ScenePlan; appearance?: PaintOf };
type Display = { focus: SceneMeshes; plan: ScenePlan };
type StageState =
  | { state: "empty"; display: null }
  | { state: "preparing"; display: Display | null; target: ScenePlan }
  | { state: "displayed"; display: Display }
  | { state: "failed"; display: Display | null; target: ScenePlan; error: string };
const EMPTY: StageState = { state: "empty", display: null };

function createStageStore(initial: StageState) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    read: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: StageState) => {
      if (Object.is(current, next)) return;
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

const perfMark = (phase: string, instances: number) => {
  if (browserHasDocument() && browserAddress().searchParams.has("scenePerf"))
    performance.mark(`scene:${phase}`, { detail: { instances } });
};

function useHeldKey(key: string) {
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

function waitTwoFrames(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let frame = 0;
    const cancelled = () => {
      cancelAnimationFrame(frame);
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancelled, { once: true });
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        signal.removeEventListener("abort", cancelled);
        resolve();
      });
    });
  });
}

/** The instance the canvas pointer is on, with its element id: attention carries only the id. */
type PointerHover = { revitId: number | null; key: string } | null;
const NO_KEYS: readonly string[] = [];

/**
 * Attention's selection, lighting and hover, painted onto the renderer. A leaf on purpose: hover
 * changes with every element the pointer crosses, and only this component re-renders for it. The
 * renderer compares the sets by content and re-marks only the elements that moved.
 */
function SceneAttention(p: {
  renderer: SceneRenderer | null;
  version: unknown;
  meshes: SceneMeshes | null;
  selected?: ReadonlySet<string>;
  lit?: ReadonlySet<string>;
  hidden?: ReadonlySet<string>;
  isolated?: ReadonlySet<string> | null;
  hoverGroup?: HoverGroup;
  pointer: RefObject<PointerHover>;
}): null {
  const attention = useLitElements(p.hoverGroup);
  const keysOf = useMemo(() => {
    const out = new Map<number, string[]>();
    for (const i of p.meshes?.instances ?? [])
      if (i.revitId !== null) out.set(i.revitId, [...(out.get(i.revitId) ?? []), i.key]);
    return out;
  }, [p.meshes]);
  const keys = (own: ReadonlySet<string> | undefined, ids: ReadonlySet<number>) =>
    new Set([...(own ?? NO_KEYS), ...[...ids].flatMap((id) => keysOf.get(id) ?? NO_KEYS)]);
  const selected = useMemo(
    () => keys(p.selected, attention.selected),
    [p.selected, attention.selected, keysOf],
  ); // eslint-disable-line react-hooks/exhaustive-deps
  const lit = useMemo(() => keys(p.lit, attention.lit), [p.lit, attention.lit, keysOf]); // eslint-disable-line react-hooks/exhaustive-deps
  const { renderer, version, hidden, isolated, pointer } = p;
  useEffect(() => {
    if (renderer && version) renderer.paint(selected, hidden, isolated, lit);
  }, [renderer, version, selected, hidden, isolated, lit]);
  const hovered = attention.hovered;
  useEffect(() => {
    if (!renderer || !version) return;
    // The pointer already named its instance; a row's hover names the element's first.
    const over = pointer.current;
    const key =
      hovered == null
        ? null
        : over?.revitId === hovered
          ? over.key
          : (keysOf.get(hovered)?.[0] ?? null);
    renderer.hoverElement(key);
  }, [renderer, version, hovered, keysOf, pointer]);
  return null;
}

export function Scene3D(props: Scene3DProps): ReactNode {
  // Hover is written here and read only by `SceneAttention`: this component never re-renders for it.
  const attentionDoc = useContext(AttentionDocument);
  const registry = useContext(RegistryContext);
  const elements = useElementIndex();
  const onHover = useCallback(
    (id: number | null) => {
      const key = id == null ? null : elements.keyOf(id);
      if (attentionDoc) setHovered(registry, key === null ? null : { doc: attentionDoc, key });
    },
    [registry, attentionDoc, elements],
  );
  const pointerHover = useRef<PointerHover>(null);

  const host = useRef<HTMLDivElement>(null);
  const observation = useNativeObservation();
  const latest = useRef({ ...props, observation, onHover });
  latest.current = { ...props, observation, onHover };
  const core = useRef<SceneRenderer | null>(null);
  const viewBeforeRequest = useRef<OrbitViewport | null>(null);
  const previousView = useRef<{
    orbit: LiveOrbit;
    bounds: Bounds;
    viewport: OrbitViewport;
    plane: PlaneViewport | null;
  } | null>(null);
  const publishedPlane = useRef<PlaneViewport | null>(null);
  const gesturing = useRef(false);
  const [failed, setFailed] = useState<{ meshes: SceneMeshes; message: string } | null>(null);
  const [stage] = useState(() => createStageStore(EMPTY));
  const stageState = useSyncExternalStore(stage.subscribe, stage.read, stage.read);

  // One async replacement owner per viewport.
  const stager = useRef({
    wanted: null as SceneRequest | null,
    job: null as { plan: ScenePlan; focus: SceneMeshes; abort: AbortController } | null,
    appearance: undefined as PaintOf | undefined,
  });

  const advance = useRef<() => void>(() => {});
  advance.current = () => {
    const s = stager.current;
    const renderer = core.current;
    const req = s.wanted;
    if (!renderer) return;
    const cancel = () => {
      const job = s.job;
      s.job = null;
      job?.abort.abort();
    };
    if (!req) {
      cancel();
      renderer.canvas.hidden = true;
      renderer.clear();
      stage.set(EMPTY);
      return;
    }
    renderer.canvas.hidden = false;
    const current = stage.read();
    const display = current.display;
    const focusChanged = display?.focus !== req.focus.meshes;
    const plan = focusChanged ? req.focus : req.context;
    if (display && samePlan(display.plan, plan)) {
      cancel();
      if (s.appearance !== req.appearance) {
        renderer.setAppearance(display.plan, req.appearance);
        s.appearance = req.appearance;
      }
      if (current.state !== "displayed") stage.set({ state: "displayed", display });
      return;
    }
    if (s.job && samePlan(s.job.plan, plan)) return;
    if (current.state === "failed" && samePlan(current.target, plan)) return;
    cancel();
    const job = { plan, focus: req.focus.meshes, abort: new AbortController() };
    s.job = job;
    stage.set({ state: "preparing", display, target: plan });
    const preserve = !focusChanged;
    void (async () => {
      const signal = job.abort.signal;
      let edit: Awaited<ReturnType<SceneRenderer["stage"]>> | undefined;
      try {
        if (preserve) await waitTwoFrames(signal);
        signal.throwIfAborted();
        perfMark("prepare-start", job.plan.meshes.instances.length);
        const prepared = await prepareScene(job.plan, signal);
        signal.throwIfAborted();
        perfMark("prepare-ready", job.plan.meshes.instances.length);
        edit = await renderer.stage(job.plan, prepared, signal, preserve);
        signal.throwIfAborted();
        edit.commit(s.wanted?.appearance);
        s.appearance = s.wanted?.appearance;
        s.job = null;
        stage.set({ state: "displayed", display: { focus: job.focus, plan: job.plan } });
        if (!preserve && !gesturing.current) {
          const pose = latest.current.orbit.read();
          if (
            pose &&
            viewportCodec.encode(pose) !==
              (viewBeforeRequest.current ? viewportCodec.encode(viewBeforeRequest.current) : null)
          )
            renderer.setViewport(pose);
          else latest.current.orbit.restore(renderer.viewport());
        }
        renderer.setClip(latest.current.clipVolume, latest.current.meshes?.bounds);
        advance.current();
      } catch (error) {
        if (s.job !== job || signal.aborted) return;
        s.job = null;
        stage.set({
          state: "failed",
          display: stage.read().display,
          target: job.plan,
          error: `Scene preparation failed: ${String(error)}`,
        });
      } finally {
        edit?.release();
      }
    })();
  };

  const meshes = props.meshes;
  const initialBounds = useRef<Bounds | null>(null);
  initialBounds.current ??= meshes?.bounds ?? null;
  const hasBounds = !!initialBounds.current;
  const currentFocus = props.focusMeshes ?? meshes;
  const focusCurrent = stageState.display?.focus === currentFocus;
  const commitVersion = stageState.display;
  const failure =
    stageState.state === "failed"
      ? stageState.error
      : failed?.meshes === meshes
        ? failed.message
        : null;
  const pending =
    stageState.state === "preparing" ||
    (!!meshes && stageState.display?.plan.meshes !== meshes && !failure);
  useBusy(pending, focusCurrent ? "Preparing nearby context..." : "Preparing model...");

  // Mount WebGL renderer and bind orbit, wheel, and pointer/picking listeners.
  useEffect(() => {
    if (!initialBounds.current) return;
    const initial = new SceneMeshes(new Float32Array(), initialBounds.current, []);
    let r: SceneRenderer;
    try {
      r = createRenderer(host.current!, initial, latest.current.wheelHost ?? host.current!);
    } catch (error) {
      if (latest.current.meshes)
        setFailed({
          meshes: latest.current.meshes,
          message: `WebGL unavailable: ${String(error)}`,
        });
      return;
    }
    core.current = r;
    advance.current();
    const isFocusLive = () =>
      stage.read().display?.focus === (latest.current.focusMeshes ?? latest.current.meshes);
    r.setOnFrame(
      (project, size, ray) =>
        isFocusLive() && latest.current.onProject?.(project, size, ray, gesturing.current),
    );
    const { canvas, moves } = r;
    const wheelHost = latest.current.wheelHost ?? host.current!;
    const orbit = latest.current.orbit;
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
        zoom: (incoming.zoom * fitDistance(initial.bounds)) / fitDistance(prev.bounds),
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
      for (const name of ATTRS) canvas.removeAttribute(name);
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
      const attributes: Partial<Record<(typeof ATTRS)[number], string>> = target
        ? revitTarget(target.ids, target.refs)
        : {};
      for (const name of ATTRS) {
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
      latest.current.onPick?.(r.pick(event), event);
    };
    const doubleClick = (event: MouseEvent) => {
      if (latest.current.pickingEnabled === false || !isFocusLive()) return;
      latest.current.onDoubleClick?.(r.pick(event), event);
    };
    const contextMenu = (event: MouseEvent) => {
      if (down?.button !== 2 || !isClick(down, event)) return event.preventDefault();
      aim(event, true);
      if (!ATTRS.some((name) => canvas.hasAttribute(name))) event.preventDefault();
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
      const s = stager.current;
      s.job?.abort.abort();
      s.job = null;
      s.wanted = null;
      stage.set(EMPTY);
      r.dispose();
      core.current = null;
      publishedPlane.current = null;
      gesturing.current = false;
    };
  }, [hasBounds, props.orbit, props.wheelHost]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const still = props.still;
    if (!still) return;
    still.current = () => core.current?.still() ?? Promise.reject(Error("No picture to export"));
    return () => void (still.current = null);
  }, [props.still]);

  useLayoutEffect(() => {
    if (meshes) core.current?.setFrameBounds(meshes.bounds);
  }, [meshes]);

  const look = useSyncExternalStore(knobsChanged, LOOK.read, LOOK.read);
  const xray = useHeldKey("x");
  const contextMode = xray && props.contextMode === "glass" ? "lines" : props.contextMode;
  const shownLook = useMemo(() => presetLook(look, props.preset ?? "all"), [look, props.preset]);
  const request = useMemo(
    () =>
      meshes && currentFocus
        ? {
            focus: scenePlan(currentFocus, props.paintOf, shownLook),
            context: scenePlan(meshes, props.paintOf, shownLook),
            appearance: props.paintOf,
          }
        : null,
    [meshes, currentFocus, props.paintOf, shownLook],
  );
  useEffect(() => {
    viewBeforeRequest.current = core.current?.viewport() ?? null;
    stager.current.wanted = request;
    advance.current();
  }, [request, hasBounds, props.orbit, props.wheelHost]);

  const live = focusCurrent ? core.current : null;
  useEffect(() => {
    if (!live || !commitVersion) return;
    live.setOrbitPivot(props.orbitPivot ?? null);
  }, [live, commitVersion, props.orbitPivot, props.wheelHost]);
  useEffect(() => {
    if (!live || !commitVersion || gesturing.current) return;
    const next = props.plane ?? null;
    if (next && publishedPlane.current && samePlane(publishedPlane.current, next.viewport)) return;
    publishedPlane.current = null;
    live.setPlane(next);
  }, [live, commitVersion, props.plane]);
  useEffect(() => {
    if (!live || !commitVersion) return;
    live.setThumbs(props.thumbs ?? {});
  }, [live, commitVersion, props.thumbs]);
  useEffect(() => {
    if (!live || !commitVersion) return;
    live.setLayers(props.layers);
  }, [live, commitVersion, props.layers]);
  useEffect(() => {
    if (!live || !commitVersion) return;
    live.lightIssue(props.hoveredIssue ?? null, props.focusedIssue ?? null);
  }, [live, commitVersion, props.hoveredIssue, props.focusedIssue]);
  useEffect(() => {
    if (!live || !commitVersion) return;
    live.setClip(props.clipVolume, meshes?.bounds);
  }, [live, commitVersion, props.clipVolume, meshes]);
  useEffect(() => {
    if (!live || !commitVersion) return;
    if (props.contextRadiusFt === undefined) live.setContextMode(contextMode);
    else live.setContextMode(contextMode, props.contextRadiusFt);
  }, [live, commitVersion, contextMode, props.contextRadiusFt]);
  useEffect(() => {
    if (!live || !commitVersion) return;
    live.setHues(props.kinds ?? NO_KINDS, props.colour ?? "firm");
  }, [live, commitVersion, props.kinds, props.colour]);
  useEffect(() => {
    if (!live || !commitVersion) return;
    live.setLook(shownLook);
  }, [live, commitVersion, shownLook]);
  useEffect(() => {
    if (props.pickingEnabled !== false) return;
    const canvas = live?.canvas;
    if (canvas) for (const name of ATTRS) canvas.removeAttribute(name);
    live?.reach(null);
    live?.hoverElement(null);
    onHover(null);
    props.onIssueHover?.(null);
  }, [live, props.pickingEnabled, commitVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <RevitTarget scope={props.pickingEnabled === false || !focusCurrent ? null : observation.scope}>
      <div
        ref={host}
        aria-busy={pending || undefined}
        data-scene-pending={pending ? "" : undefined}
        className={`relative min-h-0 overflow-hidden ${props.className ?? ""}`}
      >
        {failure ? <p className="p-2 text-ink-2">{failure}</p> : null}
        <SceneAttention
          renderer={live}
          version={commitVersion}
          meshes={props.meshes}
          selected={props.selected}
          lit={props.lit}
          hidden={props.hidden}
          isolated={props.isolated}
          hoverGroup={props.hoverGroup}
          pointer={pointerHover}
        />
        {props.children}
        {props.readout}
      </div>
    </RevitTarget>
  );
}
