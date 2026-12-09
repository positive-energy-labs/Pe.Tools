/**
 * What kit's own components (SubjectText, rows, chips, panes) need of subject attention, and nothing
 * more: the owner is `@pe/web-kernel/attention`, which imports the document context and citation
 * from here because kit cannot import the kernel. Goes with `ub-delete-kit`.
 */
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createContext, useContext } from "react";
import { subjectCode, type UniqueId } from "@pe/agent-contracts";
import { HOVER_GRACE } from "./hover-grace";

/** `<kind>:<short id>`; kinds are open. A Revit element's key is its UniqueId SubjectRef (ADR 0035). */
export type SubjectKey = `${string}:${string}`;
export type Ref = { doc: string; key: SubjectKey };
export type SubjectReference = Ref & { name: string; number: number };
export type Citation = { owner: string; refs: readonly SubjectReference[]; focus: Ref | null };
const label = (name: string) => Atom.withLabel(`attention/${name}`);
export const citation = Atom.make<Citation | null>(null).pipe(Atom.keepAlive, label("citation"));
export const picture = Atom.family((doc: string) =>
  Atom.make<{ box: (() => DOMRect | null) | null }>({ box: null }).pipe(label(`${doc}/picture`)),
);
export const AttentionDocument = createContext<string | null>(null);
export const sameRef = (a: Ref | null, b: Ref | null) => a?.doc === b?.doc && a?.key === b?.key;
/** The attention key of a Revit element; refuses an integer-only ElementId. */
export const elementKey = (uniqueId: string): SubjectKey =>
  subjectCode({ keyKind: "UniqueId", key: uniqueId as UniqueId }) as SubjectKey;
export const citationOwner = (doc: string, owner: string) => JSON.stringify([doc, owner]);
export const mention = (ref: Ref) => ({ "data-subject": ref.key, "data-subject-doc": ref.doc });
export function useMention() {
  const doc = useContext(AttentionDocument);
  return (key: SubjectKey | null | undefined) => (doc && key ? mention({ doc, key }) : {});
}
export function clearCitation(registry: AtomRegistry.AtomRegistry, owner: string) {
  if (registry.get(citation)?.owner === owner) registry.set(citation, null);
}
const clearTimers = new WeakMap<AtomRegistry.AtomRegistry, ReturnType<typeof setTimeout>>();
export function holdCitation(registry: AtomRegistry.AtomRegistry) {
  clearTimeout(clearTimers.get(registry));
  clearTimers.delete(registry);
}
export function leaveCitation(registry: AtomRegistry.AtomRegistry, owner: string) {
  holdCitation(registry);
  clearTimers.set(
    registry,
    setTimeout(() => {
      clearTimers.delete(registry);
      clearCitation(registry, owner);
    }, HOVER_GRACE),
  );
}
export function cite(registry: AtomRegistry.AtomRegistry, value: Citation) {
  holdCitation(registry);
  const old = registry.get(citation);
  if (
    old?.owner === value.owner &&
    sameRef(old.focus, value.focus) &&
    old.refs.length === value.refs.length &&
    old.refs.every(
      (ref, i) =>
        sameRef(ref, value.refs[i]!) &&
        ref.number === value.refs[i]!.number &&
        ref.name === value.refs[i]!.name,
    )
  )
    return;
  registry.set(citation, value);
}
export * from "./reach";
