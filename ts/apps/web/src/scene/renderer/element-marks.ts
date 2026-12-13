import {
  LOOK,
  OUTLINE_CHANNEL,
  paintOf,
  type Look,
  type sceneGrounds,
} from "@pe/web-kernel/scene/grounds";
import { kindHue, kindL } from "@pe/web-kernel/scene/kinds";
import { instancePositions } from "@pe/web-kernel/scene/primitives";
import { routeColour, surfaceAlpha } from "@pe/web-kernel/scene/surfaces";
import type {
  ColourMode,
  Kinds,
  Paint as InstancePaint,
  PaintOf,
  SceneInstance,
  SceneMeshes,
} from "@pe/web-kernel/scene/types";
import * as THREE from "three";
import { attentionMark, type attentionColours, type AttentionMark } from "../attention";
import { contextVisible } from "../context";
import { isGhost, type FaceBatches } from "../face-batches";
import { OUTLINE_LAYER, veilOutline } from "../outline";
import { planPaint, type ScenePlan } from "../scene-plan";
import type { VeilUniforms } from "../veil";
import type { CapMeshes } from "./cap-meshes";
import type { GhostLines } from "./ghost-lines";
import { disposeTree } from "./utils";

/** Outlines are drawn for at most this many elements per mark; past it the fill alone carries it. */
const OUTLINED = 120;
const NO_KEYS: ReadonlySet<string> = new Set();

/** The keys in exactly one of two sets: what a selection or lighting change actually touches. */
function* changedKeys(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  if (a === b) return;
  for (const key of a) if (!b.has(key)) yield key;
  for (const key of b) if (!a.has(key)) yield key;
}
const sameKeys = (a: ReadonlySet<string> | null, b: ReadonlySet<string> | null) =>
  a === b || (!!a && !!b && a.size === b.size && changedKeys(a, b).next().done === true);
const samePaint = (a: InstancePaint, b: InstancePaint) =>
  a.tier === b.tier &&
  a.kind === b.kind &&
  a.key === b.key &&
  a.variant === b.variant &&
  !a.neighbour === !b.neighbour;

export function createElementMarks(opts: {
  scene: THREE.Scene;
  origin: THREE.Vector3;
  applyClip: (target: THREE.Material) => void;
  veil: VeilUniforms;
  caps: CapMeshes;
  ghosts: GhostLines;
  getLook: () => Look;
  getGrounds: () => ReturnType<typeof sceneGrounds>;
  isDark: () => boolean;
  getAttention: () => ReturnType<typeof attentionColours>;
  getState: () => {
    meshes: SceneMeshes;
    batch: FaceBatches;
    byId: readonly SceneInstance[];
    paints: InstancePaint[];
    batchIdByKey: ReadonlyMap<string, number>;
    field: import("../veil").VeilField;
    fieldRevision: number;
    setPaintBy: (next: PaintOf) => void;
  };
  getClipPreview: () => boolean;
  onIdsDirty: () => void;
  onLayerRevision: () => void;
  onThumbsStale: () => void;
  onRender: () => void;
}) {
  const {
    scene,
    origin,
    applyClip,
    veil,
    caps,
    ghosts,
    getLook,
    getGrounds,
    isDark,
    getAttention,
    getState,
    getClipPreview,
    onIdsDirty,
    onLayerRevision,
    onThumbsStale,
    onRender,
  } = opts;

  const outlined = new THREE.Group();
  outlined.position.copy(origin);
  scene.add(outlined);

  const marked = new Map<number, AttentionMark>();
  /** Revit ids of the selected elements, for marks standing on them. */
  const selectedIds = new Set<number>();
  const litIds = new Set<number>();
  /** What the page asked to be painted. Held by reference: the sets are never mutated. */
  let selectedKeys = NO_KEYS;
  let litKeys = NO_KEYS;
  let hiddenKeys = NO_KEYS;
  let isolatedKeys: ReadonlySet<string> | null = null;
  let hoveredKey: string | null = null;
  let hoveredId: number | undefined;
  let marksChanged = false;
  /** Marks whose outline mesh no longer matches `marked`; rebuilt once, on the next frame. */
  const outlineDirty = new Set<AttentionMark>();

  /** Kind picks the hue; "mono" or a table without the kind or `unknown` is the subject ink. */
  let kinds: Kinds = {};
  let colourMode: ColourMode = "firm";
  let huesStamp = "";
  let hasContext = false;
  let hasShell = false;
  let hasStub = false;
  const colorVec = new THREE.Vector4();

  const subjectHue = (p: InstancePaint) =>
    (colourMode === "firm" ? kindHue(kinds, p.kind) : undefined) ?? getGrounds().subject;
  const subjectL = (p: InstancePaint) => (colourMode === "firm" ? kindL(kinds, p.kind) : undefined);

  const tint = (id: number, mark: AttentionMark | null = marked.get(id) ?? null) => {
    const { batch, paints } = getState();
    const grounds = getGrounds();
    const look = getLook();
    const paint = paints[id]!;
    // Highlighting changes ink only. Promoting a floor to subject made it fully opaque.
    const { tier } = paint;
    const color = routeColour(
      tier === "envelope"
        ? grounds.shell
        : tier === "context"
          ? grounds.context
          : tier === "obstacle"
            ? grounds.obstacle
            : subjectHue(paint),
      paint,
      isDark(),
      tier === "subject" || tier === "stub" ? subjectL(paint) : undefined,
    );
    if (tier === "stub") color.lerp(grounds.ground, look.subject.stubGroundMix);
    // F10 supersedes the hue-preserving lift for attention only; rest and alarm keep their meaning.
    if (mark) color.copy(getAttention()[mark]);
    const alpha = surfaceAlpha(paint, look);
    colorVec.set(color.r, color.g, color.b, alpha);
    batch.setColorAt(id, colorVec);
    caps.tint(id, color, alpha);
  };

  /** One element's mark from what is painted now. Its fill and outline follow in place; nothing
   * else is touched, so a hover costs the element left and the element entered. */
  const remark = (id: number) => {
    const { batch, byId } = getState();
    const { key } = byId[id]!;
    const mark = batch.getVisibleAt(id)
      ? attentionMark(selectedKeys.has(key), id === hoveredId, litKeys.has(key))
      : null;
    const before = marked.get(id) ?? null;
    if (mark === before) return;
    if (mark) marked.set(id, mark);
    else marked.delete(id);
    tint(id, mark);
    if (before) outlineDirty.add(before);
    if (mark) outlineDirty.add(mark);
    marksChanged = true;
  };

  /** After a batch of `remark`s: what marks standing on those elements read, then one frame. */
  const settleMarks = () => {
    if (!marksChanged) return;
    marksChanged = false;
    onLayerRevision();
    selectedIds.clear();
    litIds.clear();
    const { byId } = getState();
    for (const [id, mark] of marked) {
      const revitId = byId[id]!.revitId;
      if (revitId == null) continue;
      litIds.add(revitId);
      if (mark === "selected") selectedIds.add(revitId);
    }
    onRender();
  };

  /** The silhouette mask meshes of the marks that changed; the others keep theirs. */
  const syncOutlines = () => {
    if (!outlineDirty.size) return;
    const { meshes, byId, paints } = getState();
    for (const mark of outlineDirty) {
      for (const child of outlined.children.filter((child) => child.userData.mark === mark)) {
        outlined.remove(child);
        disposeTree(child);
      }
      const marks = [...marked].filter(([, m]) => m === mark).slice(0, OUTLINED);
      // One mesh per tier: context outlines veil (`veilOutline`), subject outlines do not.
      for (const context of [false, true]) {
        const sources = marks
          .filter(([id]) => (paints[id]!.tier === "context") === context)
          .map(([id]) => instancePositions(meshes, byId[id]!));
        if (!sources.length) continue;
        const positions = new Float32Array(sources.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const source of sources) {
          for (let i = 0; i < source.length; i++)
            positions[at++] = source[i]! - origin.getComponent(i % 3);
        }
        const mesh = new THREE.Mesh(
          new THREE.BufferGeometry().setAttribute(
            "position",
            new THREE.BufferAttribute(positions, 3),
          ),
          // Blending and depth test are set per mask pass (`outline.ts`); the offset lets the
          // element pass against its own seeded depth.
          new THREE.MeshBasicMaterial({
            color: OUTLINE_CHANNEL[mark],
            depthWrite: false,
            side: THREE.DoubleSide,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -4,
          }),
        );
        applyClip(mesh.material);
        veilOutline(mesh.material, veil, context);
        mesh.layers.set(OUTLINE_LAYER);
        mesh.frustumCulled = false;
        mesh.userData.mark = mark;
        outlined.add(mesh);
      }
    }
    outlineDirty.clear();
  };

  /** What is shown at all: the hidden and isolated sets and the look's context filters. The one
   * pass over every element, run when those change, never for a selection or a hover. */
  const applyVisibility = () => {
    const { batch, byId, paints, field, fieldRevision } = getState();
    const look = getLook();
    const preview = getClipPreview();
    hasContext = false;
    hasShell = false;
    hasStub = false;
    byId.forEach(({ key, categoryId }, id) => {
      const { tier, neighbour } = paints[id]!;
      const ghost = isGhost(paints[id]!, byId[id]!);
      const shown =
        !hiddenKeys.has(key) &&
        (!isolatedKeys || isolatedKeys.has(key)) &&
        contextVisible(categoryId, tier, look.layers, neighbour);
      if (batch.getVisibleAt(id) !== shown) {
        batch.setVisibleAt(id, shown);
        if (ghost) ghosts.markDirty();
        else onIdsDirty();
      }
      hasContext ||= shown && tier === "context" && !ghost;
      hasShell ||= shown && tier === "envelope";
      hasStub ||= shown && tier === "stub";
      caps.setVisible(id, shown && !preview);
      remark(id);
    });
    ghosts.rebuild({ field, fieldRevision, byId, batch });
    marksChanged = true;
    settleMarks();
  };

  const clearOutlined = () => {
    for (const child of outlined.children.slice()) {
      outlined.remove(child);
      disposeTree(child);
    }
  };

  return {
    outlined,
    selectedIds: selectedIds as ReadonlySet<number>,
    litIds: litIds as ReadonlySet<number>,
    hasContext: () => hasContext,
    hasShell: () => hasShell,
    hasStub: () => hasStub,
    tint,
    retintAll() {
      const { byId } = getState();
      byId.forEach((_, id) => tint(id, marked.get(id) ?? null));
    },
    syncOutlines,
    applyVisibility,
    /** What is selected, hidden, isolated and lit, by element key. Compared by content: an equal
     * set under a new object does nothing, and a changed one re-marks only the keys that moved. */
    paint: (
      selected: ReadonlySet<string> = NO_KEYS,
      hidden: ReadonlySet<string> = NO_KEYS,
      isolated: ReadonlySet<string> | null = null,
      lit: ReadonlySet<string> = NO_KEYS,
    ) => {
      const reshown = !sameKeys(hidden, hiddenKeys) || !sameKeys(isolated, isolatedKeys);
      const moved = [...changedKeys(selectedKeys, selected), ...changedKeys(litKeys, lit)];
      selectedKeys = selected;
      litKeys = lit;
      hiddenKeys = hidden;
      isolatedKeys = isolated;
      if (reshown) {
        // The thumbnails are each axis's overview: they redraw when what is shown changes, never
        // for a selection or a hover (three scene renders and a GPU readback, ~200 ms).
        onThumbsStale();
        return applyVisibility();
      }
      const { batchIdByKey } = getState();
      for (const key of moved) {
        const id = batchIdByKey.get(key);
        if (id !== undefined) remark(id);
      }
      settleMarks();
    },
    /** The element under the pointer: a lighter fill and a thin outline. Null when none. Only
     * the element left and the element entered change. */
    hoverElement: (key: string | null) => {
      if (key === hoveredKey) return;
      hoveredKey = key;
      const before = hoveredId;
      hoveredId = key === null ? undefined : getState().batchIdByKey.get(key);
      if (before !== undefined) remark(before);
      if (hoveredId !== undefined) remark(hoveredId);
      settleMarks();
    },
    /** Hue table and Colour dial: retint only, no capture or bake. */
    setHues: (next: Kinds, mode: ColourMode) => {
      // The table is plain data: an equal one under a new object retints nothing.
      const stamp = JSON.stringify([next, mode]);
      if (stamp === huesStamp) return;
      huesStamp = stamp;
      kinds = next;
      colourMode = mode;
      const { byId } = getState();
      byId.forEach((_, id) => tint(id, marked.get(id) ?? null));
      onThumbsStale();
      onRender();
    },
    /** Presentation cannot change the accepted structural plan or start a worker. */
    setAppearance: (plan: ScenePlan, next: PaintOf | undefined) => {
      const { byId, paints, setPaintBy } = getState();
      const nextPaint = planPaint(plan, next);
      setPaintBy(nextPaint);
      // The plan pins every tier, so a new callback can only move inks. Compare what it answers,
      // never its identity: an equal answer retints nothing and redraws no thumbnail.
      const changed = byId.flatMap((instance, id) => {
        const paint = paintOf(instance, nextPaint);
        const same = samePaint(paint, paints[id]!);
        paints[id] = paint;
        return same ? [] : [id];
      });
      if (!changed.length) return;
      for (const id of changed) tint(id, marked.get(id) ?? null);
      onThumbsStale();
      onRender();
    },
    onCommit() {
      const { byId, paints, batchIdByKey } = getState();
      clearOutlined();
      outlined.position.copy(origin);
      hoveredId = hoveredKey === null ? undefined : batchIdByKey.get(hoveredKey);
      LOOK.offer(
        "layers",
        "hiddenCategories",
        [
          ...new Set(
            byId
              .filter((_, id) => paints[id]!.tier === "context" || paints[id]!.tier === "stub")
              .flatMap((i) => (i.categoryId === null ? [] : [String(i.categoryId)])),
          ),
        ].sort(),
        Object.fromEntries(
          byId.filter((i) => i.categoryId !== null).map((i) => [String(i.categoryId), i.category]),
        ),
      );
      // Scene indices changed owners: every mark is re-derived, every outline rebuilt.
      marked.clear();
      for (const mark of ["selected", "lit", "hover"] as const) outlineDirty.add(mark);
      byId.forEach((_, id) => tint(id, null));
    },
    clear() {
      clearOutlined();
      marked.clear();
      outlineDirty.clear();
      hoveredId = undefined;
    },
  };
}
