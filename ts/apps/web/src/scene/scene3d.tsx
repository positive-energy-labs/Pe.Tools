/**
 * The one 3D renderer mount in the web app. Composes the WebGL renderer lifecycle with
 * `scene-stage.ts` (cancellable preparation & replacement), `scene-input.ts` (orbit/pointer/wheel
 * bindings), and `scene-attention.tsx` (narrow attention paint subscriptions).
 */
import { RegistryContext } from "@effect/atom-react";
import { useBusy } from "@pe/ui/pane";
import { AttentionDocument, setHovered } from "@pe/web-kernel/attention";
import { useElementIndex } from "@pe/web-kernel/element-index";
import { subscribe as knobsChanged } from "@pe/web-kernel/knobs/knobs";
import { RevitTarget, useNativeObservation } from "@pe/web-kernel/revit/observation";
import { LOOK } from "@pe/web-kernel/scene/grounds";
import type { OrbitViewport } from "@pe/web-kernel/scene/orbit";
import { samePlane, type PlaneAxis, type PlaneViewport } from "@pe/web-kernel/scene/plane";
import type { Project, Size } from "@pe/web-kernel/scene/projection";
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
  type SceneInstance,
} from "@pe/web-kernel/scene/types";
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
} from "react";
import type { HoverGroup } from "./lit-elements";
import type { LiveOrbit } from "./live-orbit";
import { presetLook, type ScenePreset } from "./presets";
import { createRenderer, type SceneRenderer } from "./renderer";
import { SceneAttention, type PointerHover } from "./scene-attention";
import { bindSceneInput, clearTargetAttrs, useHeldKey, type PreviousView } from "./scene-input";
import { scenePlan } from "./scene-plan";
import { useSceneStage } from "./scene-stage";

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
  /** Hovering a subject also lights these elements (its section). */
  hoverGroup?: HoverGroup;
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
  onPick?: (instance: SceneInstance | null, event: MouseEvent) => void;
  onDoubleClick?: (instance: SceneInstance | null, event: MouseEvent) => void;
  clipVolume?: ClipVolume | null;
  onProject?: (project: Project, size: Size, moving: boolean) => void;
  still?: { current: (() => Promise<Blob>) | null };
  className?: string;
  children?: ReactNode;
};

const NO_KINDS: Kinds = {};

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
  const previousView = useRef<PreviousView | null>(null);
  const publishedPlane = useRef<PlaneViewport | null>(null);
  const gesturing = useRef(false);
  const [failed, setFailed] = useState<{ meshes: SceneMeshes; message: string } | null>(null);

  const { stageState, setWanted, advance, isFocusLive, reset } = useSceneStage({
    core,
    latest,
    gesturing,
    viewBeforeRequest,
  });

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
    const wheelHost = latest.current.wheelHost ?? host.current!;
    let r: SceneRenderer;
    try {
      r = createRenderer(host.current!, initial, wheelHost);
    } catch (error) {
      if (latest.current.meshes)
        setFailed({
          meshes: latest.current.meshes,
          message: `WebGL unavailable: ${String(error)}`,
        });
      return;
    }
    core.current = r;
    advance();
    const unbind = bindSceneInput({
      renderer: r,
      initialBounds: initial.bounds,
      wheelHost,
      orbit: latest.current.orbit,
      latest,
      isFocusLive,
      pointerHover,
      previousView,
      publishedPlane,
      gesturing,
    });
    return () => {
      unbind();
      reset();
      r.dispose();
      core.current = null;
    };
  }, [hasBounds, props.orbit, props.wheelHost, advance, isFocusLive, reset]);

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
            focus: scenePlan(currentFocus, props.paintOf),
            context: scenePlan(meshes, props.paintOf),
            appearance: props.paintOf,
          }
        : null,
    [meshes, currentFocus, props.paintOf],
  );
  useEffect(() => {
    viewBeforeRequest.current = core.current?.viewport() ?? null;
    setWanted(request);
  }, [request, hasBounds, props.orbit, props.wheelHost, setWanted]);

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
    clearTargetAttrs(live?.canvas);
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
