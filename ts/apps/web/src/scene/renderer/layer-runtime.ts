import type { Look } from "@pe/web-kernel/scene/grounds";
import type { Size } from "@pe/web-kernel/scene/projection";
import type { IssueState, Layer3D, LayerFrame } from "@pe/web-kernel/scene/types";
import * as THREE from "three";
import { createDamageBatch } from "../damage-batch";
import { GLOW_LAYER } from "../glow";
import { layerMetaSignature, layerSignature, sameDamageLayer } from "../layer-signature";
import { createMarkBatch } from "../mark-batch";
import { veilMaterial, type VeilUniforms } from "../veil";
import { segmentsOf } from "./issue-picking";
import { disposeTree, fitLines } from "./utils";

type HeldLayer = {
  layer: Layer3D;
  group: THREE.Group;
  metaSignature: string;
  /** Full drawing signature for non-damage layers; null for damage layers (reconciled by source). */
  signature: string | null;
  /** The latest other layer object proven to draw the same thing (keeps build/frame pairing). */
  twin?: Layer3D;
  appearance?: {
    revision: number;
    state: IssueState;
    selected: boolean;
    lit: boolean;
    animated: boolean;
  };
};

export function createLayerRuntime(opts: {
  scene: THREE.Scene;
  applyClip: (target: THREE.Material) => void;
  veil: VeilUniforms;
  occluded: { value: number };
  getLook: () => Look;
  getInk: () => THREE.Color;
  clipContains: (point: readonly number[]) => boolean;
  isElementShown: (key: string) => boolean;
  selectedIds: ReadonlySet<number>;
  litIds: ReadonlySet<number>;
  getSize: () => Size;
  onRender: () => void;
  onThumbsStale: () => void;
}) {
  const {
    scene,
    applyClip,
    veil,
    occluded,
    getLook,
    getInk,
    clipContains,
    isElementShown,
    selectedIds,
    litIds,
    getSize,
    onRender,
    onThumbsStale,
  } = opts;

  let layerRevision = 0;
  let damageBatch: ReturnType<typeof createDamageBatch> | null = null;
  let markBatch: ReturnType<typeof createMarkBatch> | null = null;
  const layers = new Map<string, HeldLayer>();
  /** Each layer's marks as world segments, for the reach test (lines exactly, volumes by box). */
  const reachOf = new Map<string, Float32Array>();
  let litIssue: string | null = null;
  let focusedIssue: string | null = null;
  let reachedIssue: string | null = null;
  /** When the focused issue became the focus (seconds, `performance.now` clock). */
  let focusedAt = -Infinity;
  let glowing = false;

  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const motionChanged = () => {
    layerRevision++;
    onRender();
  };
  motion.addEventListener("change", motionChanged);

  const stateOf = (layer: Layer3D): IssueState => {
    const has = (key: string | null) => key !== null && !!layer.targets?.some((t) => t.key === key);
    return has(focusedIssue)
      ? "focus"
      : has(litIssue)
        ? "hover"
        : has(reachedIssue)
          ? "reach"
          : "rest";
  };

  /** A layer's drawing, built once, with what it draws taken before any material is extended. */
  const drawLayer = (layer: Layer3D, metaSignature: string) => {
    const group = new THREE.Group();
    group.name = layer.key;
    layer.build(group);
    return {
      group,
      metaSignature,
      signature: layer.damage ? null : layerSignature(layer, group),
    };
  };

  const setLayers = (next: readonly Layer3D[] = []) => {
    const fresh = new Map<string, ReturnType<typeof drawLayer>>();
    const metaByIndex: string[] = [];
    const kept = next.map((layer, index) => {
      const held = layers.get(layer.key);
      if (!held) return false;
      if (held.layer === layer || held.twin === layer) return true;
      const meta = layerMetaSignature(layer);
      metaByIndex[index] = meta;
      if (meta !== held.metaSignature || held.layer.damage?.meshes !== layer.damage?.meshes)
        return false;
      // Fast-path unchanged damage layers and identical build/frame pairs with zero temp Group alloc.
      if (
        sameDamageLayer(held.layer, layer) ||
        (!layer.damage &&
          !held.layer.damage &&
          held.layer.build === layer.build &&
          held.layer.frame === layer.frame)
      ) {
        held.twin = layer;
        return true;
      }
      const drawn = drawLayer(layer, meta);
      if (drawn.signature !== null && drawn.signature === held.signature) {
        disposeTree(drawn.group);
        held.twin = layer;
        return true;
      }
      fresh.set(layer.key, drawn);
      return false;
    });
    if (layers.size === next.length && kept.every(Boolean)) return;
    if (damageBatch) {
      scene.remove(damageBatch.group);
      damageBatch.dispose();
    }
    if (markBatch) {
      scene.remove(markBatch.group);
      markBatch.dispose();
    }
    for (const [key, held] of layers) {
      if (next.some((layer, index) => layer.key === key && kept[index])) continue;
      scene.remove(held.group);
      disposeTree(held.group);
      layers.delete(key);
      reachOf.delete(key);
    }
    next.forEach((layer, index) => {
      if (layers.has(layer.key)) return;
      const meta = metaByIndex[index] ?? layerMetaSignature(layer);
      const { group, signature } = fresh.get(layer.key) ?? drawLayer(layer, meta);
      group.traverse((object) => {
        if (object instanceof THREE.Mesh || object instanceof THREE.Line)
          for (const m of [object.material].flat() as THREE.Material[]) {
            applyClip(m);
            veilMaterial(m, veil);
          }
      });
      scene.add(group);
      layers.set(layer.key, { layer, group, metaSignature: meta, signature });
      if (layer.targets?.length) reachOf.set(layer.key, segmentsOf(group));
    });
    // Each kept layer answers by the object its group and appearance were built from.
    const held = Array.from(layers.values(), ({ layer }) => layer);
    damageBatch = held.some((layer) => layer.damage) ? createDamageBatch(held, occluded) : null;
    if (damageBatch) {
      damageBatch.group.traverse((object) => {
        if (object instanceof THREE.Mesh) {
          applyClip(object.material);
          veilMaterial(object.material, veil);
        }
      });
      scene.add(damageBatch.group);
    }
    layerRevision++;
    markBatch = createMarkBatch(
      [...layers.values()].map(({ group }) => group),
      (material) => {
        applyClip(material);
        veilMaterial(material, veil);
      },
    );
    markBatch.sync();
    scene.add(markBatch.group);
    glowing = !!damageBatch;
    for (const { group } of layers.values())
      group.traverse((object) => void (glowing ||= object.layers.isEnabled(GLOW_LAYER)));
    const { width, height } = getSize();
    fitLines(scene, width, height);
    onThumbsStale();
    onRender();
  };

  return {
    bumpRevision() {
      layerRevision++;
    },
    glowing: () => glowing,
    entries: () => layers.values(),
    reachSegments: (key: string) => reachOf.get(key),
    litIssue: () => litIssue,
    focusedIssue: () => focusedIssue,
    lightIssue: (hovered: string | null, focused: string | null) => {
      if (focused !== focusedIssue && focused !== null) focusedAt = performance.now() / 1000;
      litIssue = hovered;
      focusedIssue = focused;
      onRender();
    },
    setReachedIssue(next: string | null) {
      if (next === reachedIssue) return;
      reachedIssue = next;
      onRender();
    },
    setLayers,
    /** Runs appearance updates for layers whose state or animation ticked. Returns true if animating. */
    step(startedMs: number): boolean {
      let animate = false;
      const seconds = startedMs / 1000;
      const look = getLook();
      const ink = getInk();
      for (const held of layers.values()) {
        const { layer, group } = held;
        if (!layer.frame && !layer.damage) continue;
        const state = stateOf(layer);
        const selected = !!layer.targets?.some((t) => selectedIds.has(t.elementId));
        const lit = !!layer.targets?.some((t) => litIds.has(t.elementId));
        const before = held.appearance;
        // Camera motion changes projection, not issue appearance. Only changed states and finite
        // transitions run layer updates; semantic layer count must not multiply orbit work.
        if (
          before &&
          !before.animated &&
          before.revision === layerRevision &&
          before.state === state &&
          before.selected === selected &&
          before.lit === lit
        )
          continue;
        const at: LayerFrame = {
          look,
          contains: clipContains,
          shown: isElementShown,
          ink,
          seconds,
          reducedMotion: motion.matches,
          state,
          landed: state === "focus" ? seconds - focusedAt : Infinity,
          selected,
          lit,
        };
        let animated: boolean;
        if (layer.damage) {
          animated = damageBatch?.update(layer, at) ?? false;
        } else {
          animated = layer.frame!(group, at);
          // Only mark strokes dirty if this layer group actually owns batched mark strokes.
          markBatch?.touch(group);
        }
        held.appearance = { revision: layerRevision, state, selected, lit, animated };
        animate ||= animated;
      }
      // Geometry is unchanged between the main, thumbnail, glow and outline passes.
      if (markBatch?.sync()) {
        const { width, height } = getSize();
        fitLines(markBatch.group, width, height);
      }
      return animate;
    },
    dispose() {
      motion.removeEventListener("change", motionChanged);
      if (markBatch) {
        scene.remove(markBatch.group);
        markBatch.dispose();
        markBatch = null;
      }
      if (damageBatch) {
        scene.remove(damageBatch.group);
        damageBatch.dispose();
        damageBatch = null;
      }
    },
  };
}
