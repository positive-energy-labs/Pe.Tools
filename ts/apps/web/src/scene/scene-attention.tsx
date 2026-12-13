import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { useEffect, useMemo, type RefObject } from "react";
import { useLitElements, type HoverGroup } from "./lit-elements";
import type { SceneRenderer } from "./renderer";

/** The instance the canvas pointer is on, with its element id: attention carries only the id. */
export type PointerHover = { revitId: number | null; key: string } | null;

const NO_KEYS: readonly string[] = [];

/**
 * Attention's selection, lighting and hover, painted onto the renderer. A leaf on purpose: hover
 * changes with every element the pointer crosses, and only this component re-renders for it. The
 * renderer compares the sets by content and re-marks only the elements that moved.
 */
export function SceneAttention(p: {
  renderer: SceneRenderer | null;
  version: unknown;
  meshes: SceneMeshes | null;
  selected?: ReadonlySet<string>;
  isolated?: ReadonlySet<string> | null;
  hoverGroup?: HoverGroup;
  pointer: RefObject<PointerHover>;
}): null {
  const attention = useLitElements(p.hoverGroup);
  const keysOf = useMemo(() => {
    const out = new Map<number, string[]>();
    for (const i of p.meshes?.instances ?? [])
      if (i.revitId !== null) out.set(i.revitId, [...(out.get(i.revitId) ?? []), i.key]);
    return out;
  }, [p.meshes]);
  const selected = useMemo(
    () =>
      new Set([
        ...(p.selected ?? NO_KEYS),
        ...[...attention.selected].flatMap((id) => keysOf.get(id) ?? NO_KEYS),
      ]),
    [p.selected, attention.selected, keysOf],
  );
  const lit = useMemo(
    () => new Set([...attention.lit].flatMap((id) => keysOf.get(id) ?? NO_KEYS)),
    [attention.lit, keysOf],
  );
  const { renderer, version, isolated, pointer } = p;
  useEffect(() => {
    if (renderer && version) renderer.paint(selected, undefined, isolated, lit);
  }, [renderer, version, selected, isolated, lit]);
  const hovered = attention.hovered;
  useEffect(() => {
    if (!renderer || !version) return;
    // The pointer already named its instance; a row's hover names the element's first.
    const over = pointer.current;
    const key =
      hovered == null
        ? null
        : over?.revitId === hovered
          ? over.key
          : (keysOf.get(hovered)?.[0] ?? null);
    renderer.hoverElement(key);
  }, [renderer, version, hovered, keysOf, pointer]);
  return null;
}
