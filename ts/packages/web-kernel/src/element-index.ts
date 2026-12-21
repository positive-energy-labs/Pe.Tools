import { createContext, useContext } from "react";
import { decode, subjectCode, type UniqueId } from "@pe/host-contracts/agent";
import type { SubjectKey } from "./attention.tsx";

export const elementKey = (uniqueId: string) =>
  subjectCode({ keyKind: "UniqueId", key: uniqueId as UniqueId }) as SubjectKey;
export const elementUniqueId = (key: SubjectKey) => {
  const ref = decode(key);
  return ref.ok && ref.value.keyKind === "UniqueId" ? ref.value.key : null;
};

export type ElementIndex = {
  uniqueIdOf(id: number): string | null;
  keyOf(id: number): SubjectKey | null;
  keysOf(ids: Iterable<number>): SubjectKey[];
  idOf(key: string): number;
};

export const elementIndex = (
  elements: Iterable<{ elementId?: number | null; id?: number; uniqueId?: string | null }>,
): ElementIndex => {
  const unique = new Map<number, string>();
  const ids = new Map<string, number>();
  for (const e of elements) {
    const id = e.elementId ?? e.id;
    if (id == null || !e.uniqueId) continue;
    unique.set(id, e.uniqueId);
    ids.set(e.uniqueId, id);
  }
  const keyOf = (id: number) => (unique.has(id) ? elementKey(unique.get(id)!) : null);
  return {
    uniqueIdOf: (id) => unique.get(id) ?? null,
    keyOf,
    keysOf: (list) => [...list].flatMap((id) => keyOf(id) ?? []),
    idOf: (key) => {
      const uid = elementUniqueId(key as SubjectKey);
      return (uid && ids.get(uid)) || NaN;
    },
  };
};

export const NO_ELEMENTS = elementIndex([]);
export const ElementIndexContext = createContext<ElementIndex>(NO_ELEMENTS);
export const useElementIndex = () => useContext(ElementIndexContext);
