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

export const sceneElementKey = (handle: Handle, hostDocumentKey: string) =>
  !handle.uniqueId && handle.proposal
    ? `proposal:${handle.proposal}`
    : spaceElementKey({
        uniqueId: handle.uniqueId,
        hostDocumentKey,
        linkInstanceUniqueId: handle.linkInstanceUniqueId,
      });

export type ProposedElement = {
  readonly key: string;
  readonly edit: string;
  readonly category: string;
  readonly subject: string | null;
  readonly bounds: Bounds;
};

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

const PROPOSED_KIND = "proposed";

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

export function useProposedLook(
  proposals: ReadonlyMap<string, ProposedElement>,
  paint: PaintOf | undefined,
  kinds: Kinds | undefined,
) {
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
