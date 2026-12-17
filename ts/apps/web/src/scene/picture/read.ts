import { useSearch } from "@tanstack/react-router";
import { useMemo, useRef } from "react";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { useElementIndex, type ElementIndex } from "@pe/web-kernel/element-index";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { clipMeshes } from "#/scene/clip";
import type { Psc1Metadata } from "#/scene/psc1";
import type { RevitDetailSpaceScene } from "@pe/host-contracts/generated";
import { useSceneSource, type SceneAsk, type SourceRead } from "#/scene/scene-source";

const NO_CUTS: SceneMeshes["cuts"] = new Map();

/** Where a read belongs: its document, its focus (the selection without its representation), and the
 * system label it is shown as. */
export type PictureScope = { document: string | null; focus: string; system: string };
type Kept = { scope: PictureScope; read: SourceRead };

export type ContextRepresentation = RevitDetailSpaceScene.Req.SceneContextRepresentation;
/** The picture's focus (host element ids) and reach. A focus-only read draws no detailed context. */
export const pictureSceneRequest = (
  elementIds: readonly number[],
  focusOnly: boolean,
  contextPaddingFt: number,
  contextRepresentation: ContextRepresentation,
  maxTriangles = 1_500_000,
) => {
  if (elementIds.some((id) => !Number.isSafeInteger(id) || id <= 0))
    throw Error("Use positive host element ids separated by commas");
  if (focusOnly && !elementIds.length) throw Error("Choose host element ids to inspect");
  return {
    elementIds: [...elementIds],
    contextPaddingFt: focusOnly ? 0 : contextPaddingFt,
    maxTriangles,
    contextRepresentation:
      focusOnly && contextRepresentation !== "overview" ? "none" : contextRepresentation,
  } as const;
};
export type PictureSceneRequest = ReturnType<typeof pictureSceneRequest>;

/**
 * The picture's scene as one Pe.Space scene question: its focus named by UniqueId in the document,
 * with the capture's padding and representation. Live, a wider padding is a reach the host extends
 * once; at a History point (`at`) the same question returns the scene saved before the point.
 */
function sceneQuestion(
  document: DocumentKey,
  revision: string | number,
  request: PictureSceneRequest,
  elements: ElementIndex,
  point: string | null,
): SceneAsk | null {
  const subjects = request.elementIds.flatMap((id) => elements.uniqueIdOf(id) ?? []);
  if (!subjects.length) return null;
  const placement = { hostDocumentKey: document, linkUniqueId: null };
  return {
    kind: "query",
    revision: point ?? revision,
    request: {
      documentKey: document,
      question: {
        kind: "scene",
        scene: {
          focus: subjects.map((subjectUniqueId) => ({
            documentKey: document,
            placement,
            subjectUniqueId,
          })),
          contextPaddingFt: request.contextPaddingFt,
          contextRepresentation: request.contextRepresentation,
          maxTriangles: request.maxTriangles,
        },
      },
    },
  };
}

/**
 * The picture's one scene: it asks for exactly one scene at a time (overview, or detailed after Read
 * detailed) and keeps the last completed read of the same document drawn while the next is pending
 * or failed (N6: drawing data stays while native action authority is withdrawn). The first completed
 * read of a focus stays its exact focus owner, stable while a detailed context replaces it.
 */
export function usePictureScene(
  live: {
    document: DocumentKey | null;
    revision: string | number;
    request: PictureSceneRequest | null;
  },
  scope: PictureScope,
  refreshing: boolean,
  cuts: SceneMeshes["cuts"] = NO_CUTS,
  fixture?: SceneMeshes | null,
) {
  const { document, revision, request } = live;
  const elements = useElementIndex();
  const point = useSearch({
    strict: false,
    select: (search) => (typeof search.at === "string" ? search.at : null),
  });
  const ask = useMemo(
    () =>
      document && request && !fixture
        ? sceneQuestion(document, revision, request, elements, point)
        : null,
    [document, revision, request, fixture, elements, point],
  );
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
  // A fixture is the whole picture: its own focus, never clipped or fetched.
  const meshes = useMemo(
    () => fixture ?? (shown.meshes && clipMeshes(shown.meshes, cuts)),
    [fixture, shown.meshes, cuts],
  );
  const focusMeshes = useMemo(
    () => fixture ?? (focus && clipMeshes(focus, cuts)),
    [fixture, focus, cuts],
  );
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
      focusReady: !!(fixture ?? focus),
      omittedElements: metadata?.omittedElements ?? 0,
      unavailableElements: metadata?.unavailableElements.length ?? 0,
      completeness: metadata?.completeness ?? null,
    },
  };
}
