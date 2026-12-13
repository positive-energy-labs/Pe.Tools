import type { SceneSection } from "@pe/host-contracts/agent";
import { ContinuationMarks } from "@pe/web-kernel/scene/continuations";
import type { PictureBounds } from "@pe/web-kernel/scene/framing";
import type { OrbitViewport } from "@pe/web-kernel/scene/orbit";
import type { PictureOverlayFrame } from "@pe/web-kernel/scene/picture/content";
import type { PlaneAxis } from "@pe/web-kernel/scene/plane";
import {
  sectionProject,
  viewportProject,
  type Project,
  type Size,
} from "@pe/web-kernel/scene/projection";
import type { Section } from "@pe/web-kernel/scene/section";
import type { Bounds, PaintOf, SceneMeshes } from "@pe/web-kernel/scene/types";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import type { LiveOrbit } from "#/scene/live-orbit";
import { SectionHandles } from "#/scene/section-controls";
import { createStickyLabels } from "#/scene/sticky-labels";

export function usePictureOverlay(opts: {
  orbit: LiveOrbit;
  meshes: SceneMeshes | null;
  bounds: PictureBounds | null;
  pictureSize: Size | null;
  overlaySection: SceneSection | null;
}) {
  const { orbit, meshes, bounds, pictureSize, overlaySection } = opts;

  const held = useRef<OrbitViewport | null>(null);
  const livePose = useSyncExternalStore(orbit.subscribe, () =>
    meshes && held.current && orbit.moving() ? held.current : (held.current = orbit.read()),
  );
  // The overlay is laid out for a settled camera. While the camera moves its labels follow their
  // elements outside React (`sticky-labels.ts`) instead of fading out and popping back.
  const annotations = useRef<HTMLDivElement | null>(null);
  const [sticky] = useState(createStickyLabels);
  const [framed, setFramed] = useState<{ project: Project; size: Size } | null>(null);
  const lastFrame = useRef(framed);
  useEffect(() => {
    if (lastFrame.current !== framed && !orbit.moving()) setFramed(lastFrame.current);
  }, [livePose]); // eslint-disable-line react-hooks/exhaustive-deps

  const overlayFrame = meshes
    ? framed
    : livePose && bounds && pictureSize
      ? { project: viewportProject(livePose, bounds.scene, pictureSize), size: pictureSize }
      : null;
  const overlayProject = overlayFrame?.project;
  const annotationProject = useMemo(
    () =>
      overlayProject
        ? sticky.record(sectionProject(overlayProject, overlaySection, bounds?.scene))
        : null,
    [sticky, overlayProject, overlaySection, bounds?.scene],
  );
  // A freshly laid-out overlay stands where React put it: drop the travel from the last move.
  useLayoutEffect(() => sticky.settle(), [sticky, annotationProject]);

  const onProject = (project: Project, at: Size, moving: boolean) => {
    lastFrame.current = { project, size: at };
    if (moving || orbit.moving()) sticky.follow(annotations.current, project);
    else setFramed(lastFrame.current);
  };

  return { annotations, onProject, overlayFrame, annotationProject };
}

export function PictureOverlay(opts: {
  pending: boolean;
  annotations: RefObject<HTMLDivElement | null>;
  overlayFrame: { project: Project; size: Size } | null;
  annotationProject: Project | null;
  meshes: SceneMeshes | null;
  paintOf: PaintOf | undefined;
  selected: ReadonlySet<number>;
  pick: (id: number) => void;
  frameAt: (key: string | null) => void;
  overlay?: (frame: PictureOverlayFrame) => ReactNode;
  sectionSubject: Bounds | null;
  shownSection: SceneSection | null;
  axis: PlaneAxis | null;
  onPreviewSection: (section: Section | undefined) => void;
  onCommitSection: (section: Section) => void;
}) {
  const {
    pending,
    annotations,
    overlayFrame,
    annotationProject,
    meshes,
    paintOf,
    selected,
    pick,
    frameAt,
    overlay,
    sectionSubject,
    shownSection,
    axis,
    onPreviewSection,
    onCommitSection,
  } = opts;
  if (!overlayFrame || !annotationProject) return null;
  return (
    <div
      inert={pending || undefined}
      ref={annotations}
      className="pointer-events-none absolute inset-0"
    >
      {meshes && (
        <svg className="pointer-events-none absolute inset-0 size-full">
          <ContinuationMarks meshes={meshes} project={annotationProject} />
        </svg>
      )}
      {overlay?.({
        project: annotationProject,
        camera: overlayFrame.project,
        size: overlayFrame.size,
        meshes,
        paintOf,
        selected,
        pick: (id) => pick(id),
        frame: (id) => frameAt(meshes?.instances.find((i) => i.revitId === id)?.key ?? null),
      })}
      {meshes && sectionSubject && shownSection && shownSection.kind !== "cuts" && !axis && (
        <SectionHandles
          section={shownSection}
          subject={sectionSubject}
          project={overlayFrame.project}
          onPreview={onPreviewSection}
          onCommit={onCommitSection}
        />
      )}
    </div>
  );
}
