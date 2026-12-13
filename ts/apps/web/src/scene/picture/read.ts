import type { DocumentKey } from "@pe/host-contracts/agent";
import { useMemo, useRef } from "react";
import { useScene, type SceneRead } from "#/scene/use-scene";
import { clipMeshes } from "#/scene/clip";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import type { sceneRequest } from "#/scene/host";
type CaptureRequest = ReturnType<typeof sceneRequest>;
const EMPTY_CUTS: SceneMeshes["cuts"] = new Map();

/** N6: retain drawing data by bound document, even while native action authority is withdrawn. */
export function usePictureRead(
  capture: SceneRead,
  key: string | null,
  system: string,
  refreshing: boolean,
) {
  const last = useRef<{ key: string; system: string; read: SceneRead } | null>(null);
  if (last.current?.key !== key) last.current = null;
  if (capture.meshes && key) last.current = { key, system, read: capture };
  const holding = !capture.meshes ? last.current : null;
  const pending = capture.pending || refreshing;
  return {
    holding: pending ? holding : null,
    read: {
      ...(holding?.read ?? capture),
      error: capture.error,
      pending,
      // A current focus may be inspected while pricing refreshes. Native action authority
      // still belongs to NativeObservationScope, which independently withdraws it.
      focusReady: !!capture.meshes && capture.focusReady,
    },
  };
}

/**
 * The picture's two reads. The overview draws first: it already carries focus bounds and
 * zero-tessellation drawing data. A detailed read, when the person asks for one, replaces it
 * directly and keeps the completed overview drawn as its focus until it lands.
 */
export function useCapture(
  overview: CaptureRequest | null,
  detailed: CaptureRequest | null,
  doc: DocumentKey | null,
  epoch: number | string,
  cuts: SceneMeshes["cuts"] = EMPTY_CUTS,
): SceneRead {
  const declared = useScene(detailed ? null : overview, doc, epoch);
  const overviewKey = JSON.stringify([doc, epoch, overview]);
  const priorOverview = useRef<{ key: string; read: SceneRead } | null>(null);
  if (priorOverview.current?.key !== overviewKey) priorOverview.current = null;
  if (!detailed && declared.meshes) priorOverview.current = { key: overviewKey, read: declared };
  // Keep only a completed overview. Leaving its subscription also releases a pending overview
  // when the person supersedes it with Read detailed.
  const preview = detailed ? (priorOverview.current?.read ?? declared) : declared;
  const context = useScene(detailed, doc, epoch);
  const contextMeshes = useMemo(
    () => (context.meshes ? clipMeshes(context.meshes, cuts) : null),
    [context.meshes, cuts],
  );
  const previewMeshes = useMemo(
    () => (preview.meshes ? clipMeshes(preview.meshes, cuts) : null),
    [preview.meshes, cuts],
  );
  if (!detailed) return { ...declared, meshes: previewMeshes, focusReady: !!previewMeshes };
  return {
    ...(context.meshes ? context : preview),
    meshes: contextMeshes ?? previewMeshes,
    focusMeshes: previewMeshes,
    focusReady: !!previewMeshes,
    pending: context.pending,
    error: preview.error,
    contextError: context.error,
  };
}
