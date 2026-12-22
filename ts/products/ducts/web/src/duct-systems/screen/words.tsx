import { useContext, useMemo } from "react";
import { SubjectText, type Part } from "@pe/ui/teach";
import { SubjectTextContext } from "@pe/web-kernel/attention";
import { elementKey } from "@pe/web-kernel/element-index";
import { revitReferences, type ElementTarget } from "@pe/web-kernel/revit/element-target";

export const hint = (text?: string | null) => (text ? { "data-hint": text } : {});

export const revit = (t: ElementTarget) =>
  t.refs ? revitReferences(t.refs) : { "data-revit-ids": t.ids.join(",") || undefined };

export const col = (ch: number, more = "") => ({
  className: `inline-block flex-none truncate text-right ${more}`,
  style: { width: `${ch}ch` },
});

const PROSE_ID = /(?<![\w.:])(?<!\d,)\d{5,}(?::\d+)?(?![\w:]|[.,]\d)/g;
export type Source = string | { id: number; connector?: number };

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
          mark: { "data-subject": key },
          revit: s?.refProps?.(id),
          name: s?.nameOf(id) ?? null,
          kind: "element",
          onGo: s?.go && (() => s.go!(id)),
        };
      }}
    />
  );
}

export const Prose = (p: { text: string | readonly Source[]; revit?: readonly number[] }) => (
  <Subjects parts={useParts()(typeof p.text === "string" ? [p.text] : p.text, p.revit)} />
);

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
export const useDrawing = <T,>(value: T | undefined): Drawing<T> | undefined =>
  useMemo(
    () => (value === undefined ? undefined : (structuredClone(value) as Drawing<T>)),
    [value],
  );
