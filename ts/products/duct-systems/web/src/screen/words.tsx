/** The few adapters from duct-systems' rows and prose to `@pe/ui` (ADR 0069). */
import { useContext, useMemo } from "react";
import { SubjectText, type Mark, type Part } from "@pe/ui/teach";
// Dated exception (ADR 0069, closes at ub-delete-kit): the kernel does not carry the subject-text
// scope yet, and the ducts picture furniture this route mounts still reads kit's.
import { SubjectTextContext } from "@pe/web-kernel/attention";
import { elementKey } from "@pe/web-kernel/element-index";
import { revitReferences, type ElementTarget } from "@pe/web-kernel/revit/element-target";

/** A pointer-only hint `HintHost` opens: no tab stop, so a row keeps one focus (list's cut-title rule). */
export const hint = (text?: string | null) => (text ? { "data-hint": text } : {});

/** The element menu's attribute for a displayed target. */
export const revit = (t: ElementTarget) =>
  t.refs ? revitReferences(t.refs) : { "data-revit-ids": t.ids.join(",") || undefined };

/** A fixed, right-aligned numeric column inside a row's meta, `ch` wide. */
export const col = (ch: number, more = "") => ({
  className: `inline-block flex-none truncate text-right ${more}`,
  style: { width: `${ch}ch` },
});

/** Prose ids are 5+ digits; shorter numbers are quantities unless a part names them. */
const PROSE_ID = /(?<![\w.:])(?<!\d,)\d{5,}(?::\d+)?(?![\w:]|[.,]\d)/g;
export type Source = string | { id: number; connector?: number };

/** Teach's parts from prose and references; `ids` the text never names trail it. */
export function useParts() {
  const nameOf = useContext(SubjectTextContext)?.nameOf ?? (() => null);
  return (source: readonly Source[], ids: readonly number[] = []) => {
    const out: Part[] = [];
    const ref = (id: number, c?: number) =>
      out.push({ id: String(id), ...(c != null && { connector: String(c) }) });
    for (const part of source) {
      if (typeof part !== "string") ref(part.id, part.connector);
      else {
        let at = 0;
        for (const m of part.matchAll(PROSE_ID)) {
          const [id, c] = m[0].split(":").map(Number);
          if (!nameOf(id!)) continue;
          out.push(part.slice(at, m.index));
          ref(id!, c);
          at = m.index + m[0].length;
        }
        out.push(part.slice(at));
      }
    }
    const named = new Set(out.flatMap((p) => (typeof p === "string" ? [] : [p.id])));
    for (const id of new Set(ids.map(String)))
      if (!named.has(id)) out.push(named.size ? ", " : " · ", (named.add(id), { id }));
    return out;
  };
}

/** Subjects in text: a word lights its element on hover and goes to it on press. */
export function Subjects(p: { parts: readonly Part[]; notes?: ReadonlyMap<string, number> }) {
  const s = useContext(SubjectTextContext);
  return (
    <SubjectText
      parts={p.parts}
      notes={p.notes}
      word={(ref) => {
        const [id, uid] = [+ref.id, s?.uniqueIdOf(+ref.id)];
        const key = uid ? elementKey(uid) : `element:${id}`;
        return {
          mark: { ...s?.refProps?.(id), "data-subject": key } as Mark,
          name: s?.nameOf(id) ?? null,
          kind: "element",
          onGo: s?.go && (() => s.go!(id)),
        };
      }}
    />
  );
}

/** Prose naming elements, with `revit` ids it does not name trailing it. */
export const Prose = (p: { text: string | readonly Source[]; revit?: readonly number[] }) => (
  <Subjects parts={useParts()(typeof p.text === "string" ? [p.text] : p.text, p.revit)} />
);

/** A reading as mutable view libraries take it: a structured clone, readonly stripped. */
export type Drawing<T> = T extends string | number | boolean | bigint | symbol | null | undefined
  ? T
  : T extends (...args: never[]) => unknown
    ? T
    : T extends ReadonlyMap<infer K, infer V>
      ? Map<K, Drawing<V>>
      : T extends ReadonlySet<infer V>
        ? Set<Drawing<V>>
        : T extends object
          ? { -readonly [K in keyof T]: Drawing<T[K]> }
          : T;
/** Drawings hand mutable view libraries a copy, never the retained reading. */
export const useDrawing = <T,>(value: T | undefined): Drawing<T> | undefined =>
  useMemo(
    () => (value === undefined ? undefined : (structuredClone(value) as Drawing<T>)),
    [value],
  );
