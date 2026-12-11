/**
 * Subject attention: the one owner of selection binding, hover, landing and members, and the one
 * writer of the attribute contract `@pe/ui` teach paints (`data-subject`, `data-reach`).
 */
import * as Atom from "effect/reactivity/Atom";
import type { AtomRegistry } from "effect/reactivity/AtomRegistry";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { Rung } from "@pe/ui/teach";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

/** `<kind>:<id>`; kinds are open. A Revit element's key is its UniqueId SubjectRef (ADR 0035). */
export type SubjectKey = `${string}:${string}`;
export type Ref = { doc: string; key: SubjectKey };
export type Members = ReadonlyMap<SubjectKey, readonly SubjectKey[]>;
/** teach's rungs (`@pe/ui/teach` `Rung`) by precedence: selection wins, a landing beats contact. */
const RUNG_SET: Record<Rung, 1> = { selected: 1, landed: 1, hover: 1, cited: 1, lit: 1 };
const RUNGS = Object.keys(RUNG_SET) as Rung[];
export type Sets = Record<Rung, ReadonlySet<SubjectKey>>;
type Selection = Atom.Atom<ReadonlySet<SubjectKey>>;

const label = (name: string) => Atom.withLabel(`attention/${name}`);
const cell = <A,>(name: string, value: A) => Atom.make<A>(value).pipe(Atom.keepAlive, label(name));
type SubjectReference = Ref & { name: string; number: number };
export type Citation = { owner: string; refs: readonly SubjectReference[]; focus: Ref | null };
export const citation = cell<Citation | null>("citation", null);
export const hovered = cell<Ref | null>("hovered", null);
export const landed = cell<Ref | null>("landed", null);
/** Every mounted surface's member declarations; the later declaration of a key wins. */
const declared = Atom.family((doc: string) => cell<readonly Members[]>(`${doc}/members`, []));
/** A reference to the route Page's derived selection, never a second writable selection. */
const selection = Atom.family((doc: string) => cell<Selection | null>(`${doc}/selection`, null));

export const AttentionDocument = createContext<string | null>(null);
/** Names and navigation of a surface's element ids, for the words that mention them. */
export type SubjectTextScope = {
  doc: string;
  nameOf: (id: number) => string | null;
  /** ElementId to UniqueId: attention keys on UniqueIds, so a subject with none is not lit. */
  uniqueIdOf: (id: number) => string | null;
  go?: (id: number) => void;
  refProps?: (id: number) => Record<string, string | undefined>;
};
export const SubjectTextContext = createContext<SubjectTextScope | null>(null);
export const sameRef = (a: Ref | null, b: Ref | null) => a?.doc === b?.doc && a?.key === b?.key;
export const mention = (ref: Ref) => ({ "data-subject": ref.key, "data-subject-doc": ref.doc });
export function useMention() {
  const doc = useContext(AttentionDocument);
  return (key: SubjectKey | null | undefined) => (doc && key ? mention({ doc, key }) : {});
}
export const setHovered = (registry: AtomRegistry, ref: Ref | null) =>
  sameRef(registry.get(hovered), ref) || registry.set(hovered, ref);
/** One travel window for a citation's hover and a landing. */
const GRACE = 700;
const graceTimers = new WeakMap<AtomRegistry, ReturnType<typeof setTimeout>>();
export const holdCitation = (registry: AtomRegistry) => clearTimeout(graceTimers.get(registry));
/** Clear `owner`'s citation once the grace passes, unless a hold or a new citation comes first. */
export function leaveCitation(registry: AtomRegistry, owner: string) {
  holdCitation(registry);
  const clear = () => registry.get(citation)?.owner === owner && registry.set(citation, null);
  graceTimers.set(registry, setTimeout(clear, GRACE));
}
/** A citation is plain data of one shape, so equal text is the same citation and paints nothing. */
export function cite(registry: AtomRegistry, value: Citation) {
  holdCitation(registry);
  if (JSON.stringify(registry.get(citation)) !== JSON.stringify(value))
    registry.set(citation, value);
}
/** Mark a named go-to's arrival until `ms` passes or another landing replaces it. */
export function land(registry: AtomRegistry, ref: Ref, ms = GRACE) {
  registry.set(landed, ref);
  setTimeout(() => sameRef(registry.get(landed), ref) && registry.set(landed, null), ms);
}

/** The leaves under `keys`: transitive and cycle-bounded; an undeclared key is its own leaf. */
const expand = (members: readonly Members[], keys: Iterable<SubjectKey>) => {
  const [found, seen] = [new Set<SubjectKey>(), new Set<SubjectKey>()];
  const visit = (key: SubjectKey) => {
    if (seen.has(key)) return;
    seen.add(key);
    const children = members.findLast((m) => m.has(key))?.get(key);
    return children ? children.forEach(visit) : found.add(key);
  };
  [...keys].forEach(visit);
  return found;
};
const attention = Atom.family((doc: string) =>
  Atom.make((get) => {
    const all = get(declared(doc));
    const keys = (...refs: (Ref | null | undefined)[]) =>
      expand(
        all,
        refs.flatMap((ref) => (ref?.doc === doc ? [ref.key] : [])),
      );
    const current = [get(citation)].find((c) => c?.refs.some((ref) => ref.doc === doc)) ?? null;
    const source = get(selection(doc));
    return {
      selected: expand(all, source ? get(source) : []),
      landed: keys(get(landed)),
      hover: keys(get(hovered)),
      cited: keys(current?.focus),
      lit: keys(...(current?.focus ? [current.focus] : (current?.refs ?? []))),
      citation: current,
    };
  }).pipe(label(`${doc}/sets`)),
);
/** A ref's rung: the strongest set holding it or any of its members; null is rest. */
export const rungOf = (sets: Sets, targets: ReadonlySet<SubjectKey>): Rung | null =>
  RUNGS.find((rung) => [...targets].some((k) => sets[rung].has(k))) ?? null;
/** One atom per mark, so a change re-paints only the marks whose rung moved. */
const rung = Atom.family((id: string) => {
  const [doc, key] = JSON.parse(id) as [string, SubjectKey];
  return Atom.make((get) => rungOf(get(attention(doc)), expand(get(declared(doc)), [key])));
});
export const useAttention = (doc: string) => useAtomValue(attention(doc));

/** Declare plural subjects' members for as long as the declaring surface is mounted. */
export function useMembers(doc: string, members?: Members) {
  const registry = useContext(RegistryContext);
  useEffect(() => {
    registry.update(declared(doc), (all) => (members ? [...all, members] : all));
    return () => registry.update(declared(doc), (all) => all.filter((m) => m !== members));
  }, [doc, members, registry]);
}
/** Bind a route's real Page projection for as long as its document is displayed. */
export function useAttentionDocument(doc: string, selected: Selection) {
  const registry = useContext(RegistryContext);
  useEffect(() => {
    registry.set(selection(doc), selected);
    return () =>
      void (registry.get(selection(doc)) === selected && registry.set(selection(doc), null));
  }, [doc, selected, registry]);
}

const [MARK, IDENTITY] = ["[data-subject]", ["data-subject-doc", "data-subject"]] as const;
/**
 * A displayed document: its selection binding, members, and the one writer of hover and of
 * `data-reach` for every mark (`data-subject` + `data-subject-doc`) under it (teach SPEC: one
 * delegated scope). Enrollment is incremental, so a virtual list's scroll costs only its new rows.
 */
type ScopeProps = { doc: string; selected: Selection; members?: Members; children: ReactNode };
export function AttentionScope(p: ScopeProps) {
  const registry = useContext(RegistryContext);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  useAttentionDocument(p.doc, p.selected);
  useMembers(p.doc, p.members);
  useEffect(() => {
    if (!host) return;
    const enrolled = new Map<Element, { ref: Ref; stop: () => void }>();
    // A mark that names no document (a list row's `subject`) is this scope's document's.
    const refOf = (node: Element) => {
      const [doc, key] = IDENTITY.map((name, i) => node.getAttribute(name) ?? (i ? null : p.doc));
      return doc && key ? { doc, key: key as SubjectKey } : null;
    };
    const release = (node: Element) => (enrolled.get(node)?.stop(), enrolled.delete(node));
    const enroll = (node: Element) => {
      release(node);
      const ref = refOf(node);
      if (!ref || !host.contains(node)) return;
      const paint = (r: Rung | null) =>
        r ? node.setAttribute("data-reach", r) : node.removeAttribute("data-reach");
      const atom = rung(JSON.stringify([ref.doc, ref.key]));
      enrolled.set(node, { ref, stop: registry.subscribe(atom, paint, { immediate: true }) });
    };
    // A node that is not a mark has no ref, so enrolling or releasing it does nothing.
    const subjects = (node: Node) =>
      node instanceof Element ? [node, ...node.querySelectorAll(MARK)] : [];
    const observer = new MutationObserver((records) =>
      records.forEach((record) => {
        if (record.type === "attributes") enroll(record.target as Element);
        record.removedNodes.forEach((node) => subjects(node).forEach(release));
        record.addedNodes.forEach((node) => subjects(node).forEach(enroll));
      }),
    );
    const hover = (event: Event) => {
      const node = event.target instanceof Element ? event.target.closest(MARK) : null;
      setHovered(registry, node && host.contains(node) ? refOf(node) : null);
    };
    const leave = () =>
      [...enrolled.values()].some((e) => sameRef(e.ref, registry.get(hovered))) &&
      setHovered(registry, null);
    const listening = new AbortController();
    observer.observe(host, { childList: true, subtree: true, attributeFilter: [...IDENTITY] });
    host.addEventListener("pointerover", hover, listening);
    host.addEventListener("pointerleave", leave, listening);
    subjects(host).forEach(enroll);
    return () => {
      listening.abort();
      observer.disconnect();
      leave();
      enrolled.forEach((entry) => entry.stop());
    };
  }, [host, registry, p.doc]);
  return (
    <AttentionDocument value={p.doc}>
      <div ref={setHost} className="contents">
        {p.children}
      </div>
    </AttentionDocument>
  );
}
