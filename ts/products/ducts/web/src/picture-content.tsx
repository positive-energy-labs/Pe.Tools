import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useElementAttention } from "@pe/web-kernel/scene/attention";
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

export function useEquipment(
  scene: Scene,
  routePaint: PaintOf,
  kinds: Kinds,
  colour: ColourMode,
): { paint: (meshes: SceneMeshes | null) => PaintOf; ports: PictureLayer } {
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
  const ports = useMemo<PictureLayer>(
    () => ({
      key: "ports",
      draw: ({ meshes, paintOf }) =>
        meshes
          ? [
              portLayer(
                equipmentPorts(graphOf(meshes), meshes, paintOf ?? paint(meshes)),
                colour === "firm" ? kinds : {},
                look,
              ),
            ]
          : [],
    }),
    [graphOf, paint, colour, kinds, look],
  );
  return { paint, ports };
}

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
  covered: readonly Layer3D[];
  issues: readonly StageIssue[];
  pointOf: (id: number) => readonly number[] | null;
  issue: string;
  onRuling: (r: Ruling) => void;
}) {
  const { hovered } = useElementAttention();
  const { meshes, paintOf, camera, size } = frame;
  const captionField = useMemo(
    () => ({
      ...size,
      obstacles:
        meshes && labels.some((label) => layers.has(label.stub ? "stub-labels" : "labels"))
          ? captionObstacles(meshes, camera, paintOf, size)
          : [],
    }),
    [frame.project, camera, size, meshes, paintOf, labels, layers], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const captionLabels = useMemo(
    () =>
      meshes
        ? labels.map((label) =>
            label.stub ? { ...label, at: continuationAnchor(meshes, label.ids, label.at) } : label,
          )
        : labels,
    [meshes, labels],
  );
  const meshed = useMemo(
    () =>
      new Set(
        layers.has("meshes")
          ? (meshes?.instances.flatMap((i) => (i.revitId == null ? [] : [i.revitId])) ?? [])
          : [],
      ),
    [meshes, layers.has("meshes")], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const covered = useMemo(
    () => new Set(stageLayers.flatMap((layer) => layer.findings ?? [])),
    [stageLayers],
  );
  const marks = rulings.filter(
    (r) => !meshes || !covered.has(r.kind === "inferred" ? r.finding.id : r.issue.id),
  );
  return (
    <CaptionBounds.Provider value={captionField}>
      <Annotations
        project={frame.project}
        size={size}
        scene={scene}
        layers={layers}
        encoding={encoding}
        selected={frame.selected}
        hovered={hovered}
        labels={captionLabels}
        meshed={meshed}
        issues={issues}
        rulings={marks}
        pointOf={pointOf}
        issue={issue}
        onPick={frame.pick}
        onFrame={frame.frame}
        onRuling={onRuling}
      />
    </CaptionBounds.Provider>
  );
}
