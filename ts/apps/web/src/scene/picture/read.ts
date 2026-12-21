import { useSearch } from "@tanstack/react-router";
import { useMemo, useRef } from "react";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { useElementIndex, type ElementIndex } from "@pe/web-kernel/element-index";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { clipMeshes } from "#/scene/clip";
import { designAsk, designKey, useDesign, type Design } from "#/scene/design";
import { proposalsOf } from "#/scene/proposed";
import type { Psc1Metadata } from "#/scene/psc1";
import {
  useSceneSource,
  type SceneAsk,
  type SceneFocusRequest,
  type SourceRead,
} from "#/scene/scene-source";

const NO_CUTS: SceneMeshes["cuts"] = new Map();

export type PictureScope = { document: string | null; focus: string; system: string };
type Kept = { scope: PictureScope; read: SourceRead };

export function sceneQuestion(
  document: DocumentKey,
  revision: string | number,
  request: SceneFocusRequest,
  elements: ElementIndex,
  point: string | null,
  design: Design,
): SceneAsk | null {
  if (point === null && design.kind === "observed") {
    return request.elementIds.length ? { kind: "direct", document, revision, request } : null;
  }
  const subjects: string[] = [];
  const unresolvedElementIds: number[] = [];
  for (const id of request.elementIds) {
    const uid = elements.uniqueIdOf(id);
    if (uid) subjects.push(uid);
    else unresolvedElementIds.push(id);
  }
  if (!subjects.length && !unresolvedElementIds.length) return null;
  const placement = { hostDocumentKey: document, linkUniqueId: null };
  const asked = designAsk(design, {
    documentKey: document,
    question: {
      kind: "scene" as const,
      scene: {
        focus: subjects.map((subjectUniqueId) => ({
          documentKey: document,
          placement,
          subjectUniqueId,
        })),
        ...(unresolvedElementIds.length ? { unresolvedElementIds } : {}),
        contextPaddingFt: request.focusOnly ? 0 : request.contextPaddingFt,
        contextRepresentation: request.contextRepresentation,
        maxTriangles: request.maxTriangles,
      },
    },
  });
  if (!asked) return null;
  return {
    kind: "query",
    revision: design.kind === "proposed" ? designKey(design) : point!,
    request: asked,
  };
}

export function usePictureScene(
  live: {
    document: DocumentKey | null;
    revision: string | number;
    request: SceneFocusRequest | null;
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
  const design = useDesign();
  const ask = useMemo(
    () =>
      document && request && !fixture
        ? sceneQuestion(document, revision, request, elements, point, design)
        : null,
    [document, revision, request, fixture, elements, point, design],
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
  const proposals = useMemo(() => proposalsOf(metadata), [metadata]);
  return {
    holding: pending && held ? { system: held.scope.system } : null,
    read: {
      meshes,
      focusMeshes,
      metadata,
      receipt: shown.receipt,
      drawn: shown.receipt?.selection ?? null,
      proposals,
      pending,
      capturing: now.pending,
      error: focus ? null : now.error,
      contextError: focus ? now.error : null,
      focusReady: !!(fixture ?? focus),
      omittedElements: metadata?.omittedElements ?? 0,
      unavailableElements: metadata?.unavailableElements.length ?? 0,
      completeness: metadata?.completeness ?? null,
    },
  };
}
