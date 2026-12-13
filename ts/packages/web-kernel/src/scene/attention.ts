/**
 * The picture's adapter onto subject attention: numeric ElementIds through the pane's element index,
 * and the `issue:` kind the picture's issue marks hover. Kinds are open; each feature owns its own.
 */
import * as Atom from "effect/reactivity/Atom";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useCallback, useContext, useMemo } from "react";
import {
  AttentionDocument,
  citation,
  hovered,
  setHovered,
  useAttention,
  type SubjectKey,
} from "../attention.tsx";
import { useElementIndex } from "../element-index.ts";

/** Numeric IDs stop at the native scene adapter; attention itself only carries Subject keys. */
export function useElementAttention() {
  const doc = useContext(AttentionDocument) ?? "";
  const registry = useContext(RegistryContext);
  const state = useAttention(doc);
  const elements = useElementIndex();
  const onHover = useCallback(
    (id: number | null) => {
      const key = id == null ? null : elements.keyOf(id);
      if (doc) setHovered(registry, key === null ? null : { doc, key });
    },
    [registry, doc, elements],
  );
  return useMemo(() => {
    const numeric = (keys: Iterable<SubjectKey>) =>
      new Set([...keys].map((key) => elements.idOf(key)).filter(Number.isFinite));
    return {
      lit: numeric([...state.lit, ...state.hover]),
      hovered: numeric(state.hover).values().next().value ?? null,
      selected: numeric(state.selected),
      citation: state.citation,
      onHover,
    };
  }, [state, onHover, elements]);
}

const ISSUE = "issue:";
const hoveredIssue = Atom.family((doc: string) =>
  Atom.make((get) => {
    const ref = get(hovered);
    return ref?.doc === doc && ref.key.startsWith(ISSUE) ? ref.key.slice(ISSUE.length) : null;
  }).pipe(Atom.withLabel(`attention/${doc}/hoveredIssue`)),
);
export const useHoveredIssue = () =>
  useAtomValue(hoveredIssue(useContext(AttentionDocument) ?? ""));
/**
 * The focused element id (cited focus, else hovered) restricted to `ids` when given. Uses a
 * narrow derived atom so hovering unrelated elements never re-renders caption or readout leaves.
 */
export function useFocusedElement(ids?: ReadonlySet<number>): number | null {
  const doc = useContext(AttentionDocument) ?? "";
  const elements = useElementIndex();
  const atom = useMemo(
    () =>
      Atom.make((get) => {
        const current = get(citation);
        const focus = current?.refs.some((ref) => ref.doc === doc) ? current.focus : null;
        if (focus) {
          const id = elements.idOf(focus.key);
          if (Number.isFinite(id) && (!ids || ids.has(id))) return id;
        }
        const over = get(hovered);
        if (over?.doc === doc) {
          const id = elements.idOf(over.key);
          if (Number.isFinite(id) && (!ids || ids.has(id))) return id;
        }
        return null;
      }),
    [doc, elements, ids],
  );
  return useAtomValue(atom);
}
/** Hover an issue mark; leaving clears hover only while it is still this document's issue. */
export function useIssueHover() {
  const doc = useContext(AttentionDocument) ?? "";
  const registry = useContext(RegistryContext);
  return useCallback(
    (key: string | null) => {
      if (!doc) return;
      const current = registry.get(hovered);
      if (key === null && (current?.doc !== doc || !current.key.startsWith(ISSUE))) return;
      setHovered(registry, key === null ? null : { doc, key: `${ISSUE}${key}` });
    },
    [doc, registry],
  );
}
