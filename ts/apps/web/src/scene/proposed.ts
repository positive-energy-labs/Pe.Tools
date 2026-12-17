/**
 * Proposed geometry in a design alternative's picture (ADR 0075, MAP J8). The engine tags every row
 * it drew from a proposed edit with that edit's id (`handle.proposal`): a moved or replaced subject
 * keeps its UniqueId, an added shape has none (and ElementId 0), never a minted Revit identity. The
 * web keys an added shape by its edit (`proposal:<edit id>`), so it can never collide with or pass
 * for an observed element, and paints every proposed row in its own ink.
 */
import { useEffect, useMemo, useState } from "react";
import { spaceElementKey } from "@pe/host-contracts/agent";
import { inkOf } from "@pe/web-kernel/scene/ink";
import { markFrame, markLines } from "@pe/web-kernel/scene/marks";
import type { Bounds, Kinds, Layer3D, PaintOf } from "@pe/web-kernel/scene/types";
import type { Psc1Metadata } from "./psc1";

type Handle = {
  readonly uniqueId: string;
  readonly linkInstanceUniqueId?: string | null;
  readonly proposal?: string | null;
};

/** The scene key of one element, observed or proposed. */
export const sceneElementKey = (handle: Handle, hostDocumentKey: string) =>
  !handle.uniqueId && handle.proposal
    ? `proposal:${handle.proposal}`
    : spaceElementKey({
        uniqueId: handle.uniqueId,
        hostDocumentKey,
        linkInstanceUniqueId: handle.linkInstanceUniqueId,
      });

/** What one proposed element is, said plainly beside the picture. */
export type ProposedElement = {
  readonly key: string;
  readonly edit: string;
  readonly category: string;
  /** Moved or replaced: the observed subject it stands for; null for an added shape. */
  readonly subject: string | null;
  /** Where the proposal stands, host feet. */
  readonly bounds: Bounds;
};

/** Every proposed element a picture draws, by scene key. Empty for an observed picture. */
export const proposalsOf = (metadata: Psc1Metadata | null): ReadonlyMap<string, ProposedElement> =>
  new Map(
    (metadata?.elements ?? []).flatMap(({ handle, bounds }) =>
      handle.proposal
        ? [
            [
              sceneElementKey(handle, metadata!.evidence.documentKey),
              {
                key: sceneElementKey(handle, metadata!.evidence.documentKey),
                edit: handle.proposal,
                category: handle.category,
                subject: handle.uniqueId || null,
                bounds,
              },
            ] as const,
          ]
        : [],
    ),
  );

/** The paint kind every proposed element draws in. */
const PROPOSED_KIND = "proposed";

/** The twelve edges of a box, host feet. */
const boxEdges = (b: Bounds) => {
  const at = (i: number) =>
    [i & 1 ? b.maxX : b.minX, i & 2 ? b.maxY : b.minY, i & 4 ? b.maxZ : b.minZ] as const;
  return [
    [0, 1],
    [2, 3],
    [4, 5],
    [6, 7],
    [0, 2],
    [1, 3],
    [4, 6],
    [5, 7],
    [0, 4],
    [1, 5],
    [2, 6],
    [3, 7],
  ].map(([p, q]) => [at(p!), at(q!)] as [readonly number[], readonly number[]]);
};

/**
 * A picture's look with its proposals marked twice: proposed elements draw solid in the
 * staged-intent ink (`commit`, the hue of edits not yet built), and a dashed frame in the same ink
 * stands around each (dashed = not measured, the house's mark for a stand-in). Selection and the
 * sweep's lit obstructions retint fills; the dashed frame stays, so a proposal never reads as
 * observed whatever state it is drawn in. Every other element keeps the picture's own paint.
 */
export function useProposedLook(
  proposals: ReadonlyMap<string, ProposedElement>,
  paint: PaintOf | undefined,
  kinds: Kinds | undefined,
) {
  // The token is read once mounted: it is a CSS role, resolved by the document.
  const [ink, setInk] = useState<string | null>(null);
  useEffect(() => setInk(`#${inkOf("commit").getHexString()}`), []);
  return useMemo(() => {
    if (!proposals.size) return { paintOf: paint, kinds, layers: [] as Layer3D[] };
    const edges = [...proposals.values()].flatMap((p) => boxEdges(p.bounds));
    const frames: Layer3D = {
      key: `proposed:${ink}:${JSON.stringify(edges)}`,
      build: (group) =>
        ink &&
        group.add(markLines(edges, inkOf("commit"), { dash: { size: 0.4, gap: 0.25 }, weight: 2 })),
      frame: markFrame,
    };
    return {
      paintOf: ((instance) =>
        proposals.has(instance.key)
          ? { kind: PROPOSED_KIND, tier: "subject" }
          : paint?.(instance)) satisfies PaintOf,
      kinds: ink ? { ...kinds, [PROPOSED_KIND]: ink } : kinds,
      layers: [frames],
    };
  }, [proposals, paint, kinds, ink]);
}
