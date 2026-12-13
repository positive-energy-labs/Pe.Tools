/**
 * The ducts picture's shared content parts, for every ducts surface that mounts `Picture` (E and
 * the fan sheet): equipment paint and its ports layer, and the DOM overlay (captions, footnotes,
 * ruling pins). Picture behaviour stays in `scene/picture`; these are only marks.
 */
import { memo, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { Box } from "@pe/web-kernel/declutter";
import { LOOK, paintOf as resolvePaint } from "@pe/web-kernel/scene/grounds";
import { subscribe as knobsChanged } from "@pe/web-kernel/knobs/knobs";
import { captionObstacles } from "@pe/web-kernel/scene/framing";
import { continuationAnchor } from "@pe/web-kernel/scene/continuations";
import { portLayer } from "@pe/web-kernel/scene/ports";
import type { ColourMode } from "@pe/web-kernel/scene/types";
import { systemPaint } from "@pe/web-kernel/scene/surfaces";
import type { Kinds, Layer3D, PaintOf, SceneMeshes } from "@pe/web-kernel/scene/types";
import type { ElementIndex } from "@pe/web-kernel/element-index";
import type {
  PictureLayer,
  PictureLine,
  PictureOverlayFrame,
} from "@pe/web-kernel/scene/picture/content";
import { Annotations, type Label, type Ruling } from "./annotations.tsx";
import type { Encoding } from "./encoding.tsx";
import type { StageIssue } from "@pe/ducts-domain/stage-issue";
import { equipmentPaint, equipmentPorts } from "./paint.ts";
import type { Scene } from "./scene.ts";
import { CaptionBounds } from "./subject-labels.tsx";

const EMPTY_OBSTACLES: readonly Box[] = [];
const EMPTY_LAYERS: readonly Layer3D[] = [];
const EMPTY_KINDS: Kinds = {};
const EMPTY_IDS: ReadonlySet<number> = new Set();
const EMPTY_STRINGS: ReadonlySet<string> = new Set();

const MemoAnnotations = memo(Annotations);

/** The scene's centrelines as the picture reads them: segments first, then node points. */
export const linesOf = (scene: Scene, elements: ElementIndex): PictureLine[] => [
  ...scene.segments.flatMap((f) => {
    const key = elements.keyOf(f.segment.id);
    return key ? [{ key, points: f.segment.polyline }] : [];
  }),
  ...scene.nodes.flatMap((f) => {
    const key = elements.keyOf(f.node.id);
    return key && f.node.point ? [{ key, points: [f.node.point] }] : [];
  }),
];

/** Equipment paint over the shown meshes, and the ports layer drawn from the same scene graph. */
export function useEquipment(
  scene: Scene,
  routePaint: PaintOf,
  kinds: Kinds,
  colour: ColourMode,
): { paint: (meshes: SceneMeshes | null) => PaintOf; ports: PictureLayer } {
  // Equipment reads as its scene graph sees it; one graph per shown meshes feeds paint and ports.
  const graphOf = useMemo(() => {
    const graphs = new WeakMap<object, ReturnType<Scene["graphOf"]>>();
    const none = {};
    return (meshes: SceneMeshes | null) => {
      const at = meshes ?? none;
      let graph = graphs.get(at);
      if (!graph)
        graphs.set(
          at,
          (graph = scene.graphOf(
            meshes?.instances.flatMap((i) =>
              i.revitId !== null &&
              i.linkInstanceId === null &&
              resolvePaint(i, routePaint).tier !== "context"
                ? [i.revitId]
                : [],
            ) ?? [],
          )),
        );
      return graph;
    };
  }, [scene, routePaint]);
  const paint = useCallback(
    (meshes: SceneMeshes | null) => {
      const paint = equipmentPaint(graphOf(meshes), routePaint);
      return meshes ? systemPaint(meshes, paint) : paint;
    },
    [graphOf, routePaint],
  );
  const look = useSyncExternalStore(knobsChanged, LOOK.read, LOOK.read);
  const ports = useMemo<PictureLayer>(() => {
    const byMeshes = new WeakMap<SceneMeshes, { paint: PaintOf; layers: readonly Layer3D[] }>();
    const activeKinds = colour === "firm" ? kinds : EMPTY_KINDS;
    return {
      key: "ports",
      draw: ({ meshes, paintOf }) => {
        if (!meshes) return EMPTY_LAYERS;
        const resolvedPaint = paintOf ?? paint(meshes);
        const cached = byMeshes.get(meshes);
        if (cached && cached.paint === resolvedPaint) return cached.layers;
        const layers = [
          portLayer(equipmentPorts(graphOf(meshes), meshes, resolvedPaint), activeKinds, look),
        ];
        byMeshes.set(meshes, { paint: resolvedPaint, layers });
        return layers;
      },
    };
  }, [graphOf, paint, colour, kinds, look]);
  return { paint, ports };
}

/** The ducts DOM marks over the picture: captions, footnotes and ruling pins, at the released frame. */
export function DuctsOverlay({
  frame,
  scene,
  layers,
  encoding,
  labels,
  rulings,
  covered: stageLayers,
  issues,
  pointOf,
  issue,
  onRuling,
}: {
  frame: PictureOverlayFrame;
  scene: Scene;
  layers: ReadonlySet<string>;
  encoding: Encoding;
  labels: readonly Label[];
  rulings: readonly Ruling[];
  /** The 3D marks drawn now: a ruling they carry draws no pin. */
  covered: readonly Layer3D[];
  issues: readonly StageIssue[];
  pointOf: (id: number) => readonly number[] | null;
  issue: string;
  onRuling: (r: Ruling) => void;
}) {
  const { meshes, paintOf, camera, size, project, selected } = frame;
  const stableSize = useMemo(
    () => ({ width: size.width, height: size.height }),
    [size.width, size.height],
  );
  const layersKey = [...layers].sort().join("\n");
  const stableLayers = useMemo(
    () => (layersKey ? new Set(layersKey.split("\n")) : EMPTY_STRINGS),
    [layersKey],
  );
  const hasVisibleLabels = labels.some((label) =>
    stableLayers.has(label.stub ? "stub-labels" : "labels"),
  );
  const captionField = useMemo(
    () => ({
      ...stableSize,
      obstacles:
        meshes && hasVisibleLabels
          ? captionObstacles(meshes, camera, paintOf, stableSize)
          : EMPTY_OBSTACLES,
    }),
    [stableSize, meshes, camera, paintOf, hasVisibleLabels],
  );
  const captionLabels = useMemo(
    () =>
      meshes && labels.some((label) => label.stub)
        ? labels.map((label) =>
            label.stub ? { ...label, at: continuationAnchor(meshes, label.ids, label.at) } : label,
          )
        : labels,
    [meshes, labels],
  );
  const meshesOn = stableLayers.has("meshes");
  const meshed = useMemo(
    () =>
      meshesOn && meshes
        ? new Set(meshes.instances.flatMap((i) => (i.revitId == null ? [] : [i.revitId])))
        : EMPTY_IDS,
    [meshes, meshesOn],
  );
  const coveredKey = useMemo(
    () =>
      stageLayers.length ? stageLayers.flatMap((layer) => layer.findings ?? []).join("\n") : "",
    [stageLayers],
  );
  const covered = useMemo(
    () => (coveredKey ? new Set(coveredKey.split("\n")) : EMPTY_STRINGS),
    [coveredKey],
  );
  const marks = useMemo(
    () =>
      !rulings.length || !meshes || !covered.size
        ? rulings
        : rulings.filter((r) => !covered.has(r.kind === "inferred" ? r.finding.id : r.issue.id)),
    [rulings, meshes, covered],
  );
  // Picture passes fresh pick/frame closures on unrelated renders (e.g. issue hover); keep the
  // memoized Annotations leaf insulated so only its narrow attention leaves re-render on hover.
  const pickRef = useRef(frame.pick);
  pickRef.current = frame.pick;
  const frameRef = useRef(frame.frame);
  frameRef.current = frame.frame;
  const rulingRef = useRef(onRuling);
  rulingRef.current = onRuling;
  const stablePick = useCallback(
    (id: number, at: { x: number; y: number }) => pickRef.current(id, at),
    [],
  );
  const stableFrame = useCallback((id: number) => frameRef.current(id), []);
  const stableRuling = useCallback((r: Ruling) => rulingRef.current(r), []);
  return (
    <CaptionBounds.Provider value={captionField}>
      <MemoAnnotations
        project={project}
        size={stableSize}
        scene={scene}
        layers={stableLayers}
        encoding={encoding}
        selected={selected}
        labels={captionLabels}
        meshed={meshed}
        issues={issues}
        rulings={marks}
        pointOf={pointOf}
        issue={issue}
        onPick={stablePick}
        onFrame={stableFrame}
        onRuling={stableRuling}
      />
    </CaptionBounds.Provider>
  );
}
