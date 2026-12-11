import { useMemo } from "react";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import type { Members, SubjectKey } from "@pe/web-kernel/attention";
import { cellMembers, selectedKeys } from "./cell-focus";
import { ductElements } from "./identity";

interface DuctAttention {
  readonly selected: readonly SubjectKey[];
  readonly members: Members;
  readonly references: readonly { readonly elementId: number; readonly uniqueId?: string | null }[];
}

export function useDuctAttention(
  snapshot: DuctSnapshot | { readonly kind: "absent" } | undefined,
  selectedIds: readonly string[],
): DuctAttention {
  const validSnapshot = snapshot && !("kind" in snapshot) ? snapshot : undefined;
  const elements = useMemo(() => ductElements(validSnapshot), [validSnapshot]);
  const selected = useMemo(() => selectedKeys(selectedIds), [selectedIds]);
  const members = useMemo(() => cellMembers(selected, elements), [selected, elements]);
  const references = useMemo(
    () =>
      validSnapshot
        ? [...validSnapshot.nodes, ...validSnapshot.segments].map(({ id, uniqueId }) => ({
            elementId: id,
            uniqueId,
          }))
        : [],
    [validSnapshot],
  );
  return { selected, members, references };
}
