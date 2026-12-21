import { useMemo } from "react";
import type { DuctSnapshot } from "@pe/ducts-domain/types";

import { snapshotById } from "@pe/ducts-domain/readiness";

import { elementNamer } from "../element-names.tsx";
import { encodingFor, type Encoding } from "../encoding.tsx";
import { indexOf, sceneOf } from "../scene.ts";
import { flowDirections } from "./flow.ts";

export interface GroupEncoding {
  encoding: Encoding;
  nameOf: (id: number) => string | null;
  counts: ReadonlyMap<string, number>;
}

export function useGroupEncoding(
  snapshot: DuctSnapshot | null,
  priced: Parameters<typeof indexOf>[1],
  groups: readonly string[],
  key: string,
): GroupEncoding {
  const facts = useMemo(
    () =>
      snapshot
        ? sceneOf(indexOf(snapshot, priced), groups, () => true)
        : { segments: [], nodes: [] },
    [snapshot, priced, groups],
  );
  const directions = useMemo(
    () =>
      snapshot && key === "flow"
        ? new Map(groups.flatMap((g) => [...flowDirections(snapshot, g)]))
        : undefined,
    [snapshot, groups, key],
  );
  const nameOf = useMemo(() => {
    if (!snapshot) return () => null;
    const { nodes } = snapshotById(snapshot);
    const fallback = elementNamer(snapshot, null);
    return (id: number) => {
      const node = nodes.get(id);
      const typed = node ? [node.family, node.type].filter(Boolean).join(" : ") : "";
      return node?.label || typed || fallback(id);
    };
  }, [snapshot]);
  return useMemo(() => {
    const encoding = encodingFor(key, facts, directions);
    const counts = new Map<string, number>();
    for (const f of [...facts.segments, ...(encoding.nodes ? facts.nodes : [])]) {
      const bin = encoding.bin(f);
      counts.set(bin, (counts.get(bin) ?? 0) + 1);
    }
    return { encoding, counts, nameOf };
  }, [key, facts, directions, nameOf]);
}
