import { useMemo, useRef } from "react";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { clipMeshes } from "#/scene/clip";
import type { Psc1Metadata } from "#/scene/psc1";
import { useSceneSource, type SceneAsk, type SourceRead } from "#/scene/scene-source";

const NO_CUTS: SceneMeshes["cuts"] = new Map();

/** Where a read belongs: its document, its focus (the selection without its representation), and the
 * system label it is shown as. */
export type PictureScope = { document: string | null; focus: string; system: string };
type Kept = { scope: PictureScope; read: SourceRead };

/**
 * The picture's one scene: it asks for exactly one scene at a time (overview, or detailed after Read
 * detailed) and keeps the last completed read of the same document drawn while the next is pending
 * or failed (N6: drawing data stays while native action authority is withdrawn). The first completed
 * read of a focus stays its exact focus owner, stable while a detailed context replaces it.
 */
export function usePictureScene(
  ask: SceneAsk | null,
  scope: PictureScope,
  refreshing: boolean,
  cuts: SceneMeshes["cuts"] = NO_CUTS,
) {
  const now = useSceneSource(ask);
  const last = useRef<Kept | null>(null);
  const base = useRef<Kept | null>(null);
  if (last.current?.scope.document !== scope.document) last.current = null;
  if (base.current?.scope.focus !== scope.focus || base.current.scope.document !== scope.document)
    base.current = null;
  if (now.meshes && scope.document) {
    last.current = { scope, read: now };
    base.current ??= { scope, read: now };
  }
  const shown = now.meshes ? now : (last.current?.read ?? now);
  const focus = base.current?.read.meshes ?? null;
  const meshes = useMemo(
    () => shown.meshes && clipMeshes(shown.meshes, cuts),
    [shown.meshes, cuts],
  );
  const focusMeshes = useMemo(() => focus && clipMeshes(focus, cuts), [focus, cuts]);
  const pending = now.pending || refreshing;
  const held = !now.meshes && last.current?.scope.focus !== scope.focus ? last.current : null;
  const metadata: Psc1Metadata | null = shown.metadata;
  return {
    /** The last read of another selection, still drawn while this one is pending. */
    holding: pending && held ? { system: held.scope.system } : null,
    read: {
      meshes,
      focusMeshes,
      metadata,
      receipt: shown.receipt,
      pending,
      capturing: now.pending,
      // A failed detailed read leaves the focus usable: its failure is the context's alone.
      error: focus ? null : now.error,
      contextError: focus ? now.error : null,
      // A current focus may be inspected while pricing refreshes. Native action authority still
      // belongs to NativeObservationScope, which independently withdraws it.
      focusReady: !!focus,
      omittedElements: metadata?.omittedElements ?? 0,
      unavailableElements: metadata?.unavailableElements.length ?? 0,
      completeness: metadata?.completeness ?? null,
    },
  };
}
