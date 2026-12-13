import type { DocumentKey, PicturePage } from "@pe/host-contracts/agent";
import type { Members, SubjectKey } from "@pe/web-kernel/attention";
import type { ElementIndex } from "@pe/web-kernel/element-index";
import { framingPoints, type PictureBounds } from "@pe/web-kernel/scene/framing";
import {
  boundsOfInstances,
  boundsOfPoints,
  frame,
  type OrbitViewport,
} from "@pe/web-kernel/scene/orbit";
import type { PictureContent, PictureLine } from "@pe/web-kernel/scene/picture/content";
import { viewportProject, type Size } from "@pe/web-kernel/scene/projection";
import type { Bounds, SceneMeshes } from "@pe/web-kernel/scene/types";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { sceneRequest, type ContextRepresentation } from "#/scene/host";
import { useLiveOrbit } from "#/scene/live-orbit";
import { projectBounds, stageViewport, type useStage } from "#/scene/stage-controller";
import { useCapture, usePictureRead } from "./read";
import { jumpSubject } from "./selection";

export type PictureContext = Extract<ContextRepresentation, "overview" | "meshes">;
export const CONTEXT_DEFAULT: PictureContext = "overview";

const centrelinePoints = (
  lines: readonly PictureLine[],
  elements?: ElementIndex,
  ids?: ReadonlySet<number>,
) => lines.flatMap((line) => (!ids || ids.has(elements!.idOf(line.key)) ? line.points : []));

export function boundsOfIds(
  meshes: SceneMeshes | null,
  lines: readonly PictureLine[],
  ids: ReadonlySet<number>,
  elements: ElementIndex,
): Bounds | null {
  return (
    (meshes && boundsOfInstances(meshes, (i) => i.revitId !== null && ids.has(i.revitId))) ??
    boundsOfPoints(centrelinePoints(lines, elements, ids))
  );
}

const poseOf = (
  viewport: PicturePage["viewport"],
  bounds: PictureBounds | null,
  size?: Size | null,
): OrbitViewport | null =>
  viewport?.kind === "orbit"
    ? { ...viewport, pivot: [viewport.pivot[0], viewport.pivot[1], viewport.pivot[2]] }
    : bounds && size
      ? frame(bounds.scene, bounds.subject, undefined, size.width / size.height, bounds.points?.())
      : null;

function captureRequest(
  focus: PictureContent["focus"],
  context: boolean,
  radiusFt: number,
  representation: ContextRepresentation,
  maxTriangles = 3_000_000,
) {
  const ids = [...new Set([...focus.walked, ...focus.near])].filter((id) => id > 0);
  if (!ids.length) return null;
  return {
    ...sceneRequest(
      ids.sort((a, b) => a - b),
      representation !== "meshes" && !context,
      representation === "meshes" ? Math.max(5, radiusFt) : radiusFt,
      representation,
    ),
    maxTriangles,
  };
}

export function usePictureCapture<L extends string, F extends string>(opts: {
  source: {
    native: DocumentKey | null;
    doc: DocumentKey | null;
    version: string;
    label: string;
    refreshing: boolean;
  };
  page: PicturePage<L, F>;
  content: Pick<PictureContent<L, F>, "focus" | "capture" | "lines">;
  pictureSize: Size | null;
}) {
  const { source, page, content, pictureSize } = opts;
  const detailScope = JSON.stringify([source.native, source.version, content.focus]);
  const [detailedScope, setDetailedScope] = useState<string | null>(null);
  const contextRepresentation: PictureContext =
    detailedScope === detailScope ? "meshes" : CONTEXT_DEFAULT;
  const setContextRepresentation = (representation: PictureContext) =>
    setDetailedScope(representation === "meshes" ? detailScope : null);

  const request = useMemo(
    () =>
      captureRequest(
        content.focus,
        page.context !== "off",
        page.contextRadiusFt,
        contextRepresentation,
        content.capture?.maxTriangles,
      ),
    [
      content.focus,
      page.context,
      page.contextRadiusFt,
      contextRepresentation,
      content.capture?.maxTriangles,
    ],
  );
  const overviewRequest = request
    ? { ...request, contextRepresentation: "overview" as const }
    : null;
  const captured = useCapture(
    pictureSize ? overviewRequest : null,
    pictureSize && contextRepresentation === "meshes" ? request : null,
    source.native,
    source.version,
    content.capture?.cuts,
  );
  const fixture = content.capture?.meshes;
  const capture = fixture ? { ...captured, meshes: fixture, focusMeshes: fixture } : captured;
  const pictureKey = request ? (source.native ?? source.doc) : null;
  const { read, holding, displayState } = usePictureRead(
    capture,
    pictureKey,
    source.label,
    source.refreshing,
  );
  const meshes = read.meshes;
  const bounds = useMemo<PictureBounds | null>(() => {
    if (meshes)
      return {
        scene: meshes.bounds,
        subject: boundsOfInstances(meshes, (i) => i.focus) ?? meshes.bounds,
        points: () => framingPoints(meshes),
      };
    const own = boundsOfPoints(centrelinePoints(content.lines));
    return own && { scene: own, subject: own };
  }, [meshes, content.lines]);

  return {
    contextRepresentation,
    setContextRepresentation,
    capture,
    pictureKey,
    read,
    holding,
    displayState,
    meshes,
    bounds,
  };
}

export function usePictureHost() {
  const [pictureHost, setPictureHost] = useState<HTMLDivElement | null>(null);
  const [pictureSize, setPictureSize] = useState<Size | null>(null);
  useEffect(() => {
    if (!pictureHost) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect;
      setPictureSize((before) =>
        before?.width === width && before.height === height
          ? before
          : width > 0 && height > 0
            ? { width, height }
            : null,
      );
    });
    observer.observe(pictureHost);
    return () => observer.disconnect();
  }, [pictureHost]);
  return { pictureHost, setPictureHost, pictureSize };
}

export function usePictureNavigation<L extends string, F extends string>(opts: {
  pictureKey: string | null;
  pictureHost: HTMLDivElement | null;
  pictureSize: Size | null;
  bounds: PictureBounds | null;
  meshes: SceneMeshes | null;
  lines: readonly PictureLine[];
  members: Members;
  elements: ElementIndex;
  page: PicturePage<L, F>;
  setPage: (next: Partial<PicturePage<L, F>>) => void;
  jump?: RefObject<((key: SubjectKey) => void) | null>;
}) {
  const {
    pictureKey,
    pictureHost,
    pictureSize,
    bounds,
    meshes,
    lines,
    members,
    elements,
    page,
    setPage,
    jump,
  } = opts;

  const cameraScope = `${pictureKey}/${page.picture}`;
  const initial = useRef<{ scope: string; pose: OrbitViewport | null }>({
    scope: cameraScope,
    pose: null,
  });
  if (initial.current.scope !== cameraScope) initial.current = { scope: cameraScope, pose: null };
  if (!initial.current.pose) initial.current.pose = poseOf(null, bounds, pictureSize);
  const pose = useMemo(
    () => (page.viewport ? poseOf(page.viewport, bounds, pictureSize) : initial.current.pose),
    [page.viewport, bounds, pictureSize, cameraScope],
  );

  const landing = useRef<(() => void) | null>(null);
  const pictureJump = useRef<((key: SubjectKey) => void) | null>(null);
  useEffect(() => {
    if (!jump) return;
    const callback = pictureJump.current;
    jump.current = callback;
    return () => {
      if (jump.current === callback) jump.current = null;
    };
  });

  const orbit = useLiveOrbit(
    pose,
    stageViewport(setPage),
    cameraScope,
    JSON.stringify(page.viewport),
    bounds?.scene,
    landing,
  );

  const [landed, setLanded] = useState<{ box: DOMRect | null; n: number } | null>(null);
  const [absent, setAbsent] = useState<string | null>(null);

  const onScreen = (b: Bounds | null): DOMRect | null => {
    const rect = pictureHost?.querySelector("[data-model-picture]")?.getBoundingClientRect();
    const now = orbit.read();
    const project = b && now && bounds && rect ? viewportProject(now, bounds.scene, rect) : null;
    return b && project && rect ? projectBounds(b, project, rect) : null;
  };
  const markLanding = (ids: ReadonlySet<number>) => () => {
    const hostRect = pictureHost?.getBoundingClientRect();
    const box = onScreen(boundsOfIds(meshes, lines, ids, elements));
    setLanded({
      n: performance.now(),
      box:
        box && hostRect
          ? DOMRect.fromRect({
              x: box.x - hostRect.left,
              y: box.y - hostRect.top,
              width: box.width,
              height: box.height,
            })
          : null,
    });
  };
  const jumpTo = (stage: Pick<ReturnType<typeof useStage>, "poseOf">, key: SubjectKey) => {
    const { selected: next, ids } = jumpSubject(key, members, elements);
    const same = next === page.selected;
    const box = ids.size ? boundsOfIds(meshes, lines, ids, elements) : null;
    setLanded(null);
    setAbsent(
      page.picture === "model" && !box
        ? `${Number.isFinite(elements.idOf(key)) ? elements.idOf(key) : key} is not in this picture`
        : null,
    );
    const view = page.picture === "model" && box ? stage.poseOf(box) : null;
    if (!view) return same ? undefined : setPage({ selected: next, issue: "" });
    landing.current = markLanding(ids);
    setPage(same ? { viewport: view } : { selected: next, issue: "", viewport: view });
  };

  return { pose, orbit, pictureJump, landed, setLanded, absent, setAbsent, jumpTo };
}
