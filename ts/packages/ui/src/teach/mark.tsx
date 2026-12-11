/** The subject vocabulary (SPEC rows 1–10): marks, the one reach writer, subject words, key glyphs. */
import type { ReactNode } from "react";
import { chordLabel } from "../write/keys.ts";

export type Rung = "selected" | "hover" | "cited" | "lit" | "landed";
export type Mark = { "data-subject": string; "data-reach"?: Rung };

/** Identity and rung, never row content, so a virtual row and a mounted one carry the same mark. */
export const mark = (key: string, rung: Rung | null): Mark => ({
  "data-subject": key,
  "data-reach": rung ?? undefined,
});

/**
 * One delegated writer per surface (a React 19 ref callback): pointer and focus reach a subject
 * alike, and moving between the children of one mark does not fire again.
 */
export const reachScope = (onReach: (key: string | null) => void) => (el: Element | null) => {
  const ac = new AbortController();
  const key = (n: EventTarget | null) => {
    const m = (n as Element | null)?.closest?.("[data-subject]");
    return m && el!.contains(m) ? m.getAttribute("data-subject") : null;
  };
  // Stateless, so a ref callback re-made on every render loses nothing: an over/in reports the
  // move between two marks, an out or focusout reports only leaving the surface.
  const reach = (e: Event) => {
    const [at, to, out] = [key(e.target), (e as FocusEvent).relatedTarget, e.type.endsWith("out")];
    if (out ? at && !el!.contains(to as Node) : at !== key(to)) onReach(out ? null : at);
  };
  for (const type of ["pointerover", "pointerout", "focusin", "focusout"])
    el?.addEventListener(type, reach, { signal: ac.signal });
  return () => ac.abort();
};

/** A subject named in text; `connector` tells apart places on one subject. */
export type Ref = { id: string; connector?: string };
export type Part = string | Ref;
/** What the kernel knows of a subject: its mark, name (null: unknown) and kind word, go-to, and the
 *  Revit elements it stands for (the kernel's `revitTarget`), which the element menu reads. */
export type Word = { mark: Mark; name: string | null; kind: string; onGo?: () => void } & Revit;
type Revit = { revit?: Partial<Record<`data-revit-${string}`, string>> };

/** One footnote number per subject across every line passed, in order of first mention. */
export const footnotes = (...lines: readonly (readonly Part[])[]) => {
  const ids = lines.flat().flatMap((p) => (typeof p === "string" ? [] : [p.id]));
  return new Map([...new Set(ids)].map((id, i) => [id, i + 1]));
};
const sup = (n?: number) => `${n ?? ""}`.replace(/\d/g, (d) => "⁰¹²³⁴⁵⁶⁷⁸⁹"[+d]!);
const WORD = "cursor-pointer underline decoration-(--line-2)";

/**
 * Text naming subjects: each shows its name or kind word plus its footnote, never a raw id. Lines
 * that share a footnote owner (a heading and its description) pass one `notes` from `footnotes`.
 */
export function SubjectText(p: {
  parts: readonly Part[];
  word: (ref: Ref) => Word;
  notes?: ReadonlyMap<string, number>;
}) {
  const notes = p.notes ?? footnotes(p.parts);
  return p.parts.map((part, i) => {
    if (typeof part === "string") return part;
    const w = p.word(part);
    return (
      <button key={i} type="button" {...w.mark} {...w.revit} className={WORD} onClick={w.onGo}>
        {(w.name ?? w.kind) + sup(notes.get(part.id))}
      </button>
    );
  });
}

/** A pointer gesture as a scope declares it (`web-kernel/src/scene/gestures.ts`, which adds `scroll`). */
export type Gesture = {
  pointer: "click" | "double-click" | "drag" | "right-drag" | "wheel" | "pinch" | "scroll";
  keys?: readonly string[];
  label: string;
};
const word = (pointer: string) => pointer[0]!.toUpperCase() + pointer.slice(1);

const KEY = "inline-flex min-h-5 items-center rounded-(--radius) px-1 font-sans text-small";
const kbd = (name: string, face: ReactNode = name) => (
  <kbd aria-label={name} className={`${KEY} shadow-(--shadow-raised)`}>
    {face}
  </kbd>
);

/** The one key glyph: a chord in the hotkey library's words, or a gesture with its held keys. */
export const Key = (p: { chord: string } | Omit<Gesture, "label">) =>
  kbd("chord" in p ? chordLabel(p.chord) : [...(p.keys ?? []), word(p.pointer)].join("+"));

/** Revit's Selection Box verb: the smallest key, `BX` (N2, L170). */
export const SelectionBox = () => kbd("Selection Box", "BX");

/** Revit's Select verb: the reticle (N2, L170). */
export const Select = () =>
  kbd(
    "Select",
    <svg viewBox="0 0 12 12" className="size-3 fill-none stroke-current" aria-hidden>
      <path d="M2.5 6a3.5 3.5 0 0 0 7 0a3.5 3.5 0 0 0-7 0M6 0v3M6 9v3M0 6h3M9 6h3" />
    </svg>,
  );
