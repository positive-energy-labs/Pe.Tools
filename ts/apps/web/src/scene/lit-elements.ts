/**
 * What attention lights in a picture, as element ids. Hover moves with the pointer, so only small
 * leaves subscribe here (the renderer's paint adapter, the globe): a hover re-renders them and
 * never the picture tree around them.
 */
import { useAtomValue } from "@effect/atom-react";
import {
  AttentionDocument,
  hovered as hoveredRef,
  type SubjectKey,
} from "@pe/web-kernel/attention";
import { useElementAttention } from "@pe/web-kernel/scene/attention";
import { useContext, useMemo } from "react";

/** Hovering this subject also lights these elements (an element's section); none for a group. */
export type HoverGroup = (hovered: SubjectKey) => readonly number[] | null | undefined;

export function useLitElements(hoverGroup?: HoverGroup) {
  const doc = useContext(AttentionDocument);
  const { lit, selected, hovered } = useElementAttention();
  const over = useAtomValue(hoveredRef);
  const group = over && over.doc === doc ? hoverGroup?.(over.key) : null;
  return useMemo(
    () => ({ selected, hovered, lit: group?.length ? new Set([...lit, ...group]) : lit }),
    [lit, selected, hovered, group],
  );
}
