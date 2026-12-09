/** Search box, pills and completion (SPEC rows 14–18; COHESION: no ghost, no caret anchoring). */
import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { EMPTY, type Collection, type Pill } from "./collection.ts";
import { useKeys } from "./keys.ts";

/** Completion: closed, the field list (row one is the typed words), or one field's values. */
type Menu = false | null | string;
type Option = { label: string; count?: number; off?: boolean; run: () => void };
const BAR =
  "group sticky top-0 z-3 flex min-h-row flex-wrap items-center gap-1 bg-(--recess) px-gutter shadow-(--shadow-well)";
const PILL = "rounded-(--radius) border border-line-2 px-1 data-not:line-through";
const MENU = "absolute inset-x-0 top-full bg-(--on) shadow-(--shadow-float)";
const OPT = "flex gap-2 px-gutter aria-disabled:text-ink-mute";
const still = (el?: HTMLElement | null) => el?.focus({ preventScroll: true });

type Props<T> = { of: Collection<T>; rows: RefObject<HTMLElement | null> };

export function Search<T>({ of, rows }: Props<T>) {
  const [q, fields, list] = [of.query, of.input.fields ?? [], useId()];
  const box = useRef<HTMLInputElement>(null);
  const pane = useRef<HTMLElement | null>(null);
  const escaped = useRef(false); // the last Escape removed a pill, so the next one hands focus to the rows
  const [[menu, at], setMenu] = useState<[Menu, number]>([false, 0]);
  const [edit, setEdit] = useState<number | null>(null); // the reopened pill (L154)
  const [draft, setDraft] = useState("");
  useLayoutEffect(() => void (edit != null && box.current?.select()), [edit]);
  const open = (m: Menu) => (setMenu([m, 0]), m === false && setEdit(null)); // closing restores a reopened pill
  const put = (pills: readonly Pill[]) => (of.setQuery({ ...q, pills }, "now"), open(false));
  const field = edit == null ? menu : q.pills[edit]!.field;
  const pick = (field: string, value: string) => {
    const i = edit ?? q.pills.findIndex((p) => p.field === field); // one pill per field, replaced in place
    put(i < 0 ? [...q.pills, { field, value }] : q.pills.with(i, { field, value }));
  };
  const typed = (v: string) => edit == null || draft === q.pills[edit]!.value || v.includes(draft);
  const options: Option[] =
    menu === false
      ? []
      : field
        ? [...of.counts(field)]
            .filter(([v]) => typed(v)) // zero-count values show disabled (L153)
            .map(([v, n]) => ({
              label: v || "empty",
              count: n,
              off: !n,
              run: () => pick(field, v),
            }))
        : [
            ...(q.words
              ? [{ label: `“${q.words}”`, count: of.shown, run: () => open(false) }]
              : []),
            ...fields.map((f) => ({ label: f.label, run: () => open(f.id) })),
          ];
  const cur = Math.min(at, options.length - 1);
  const type = (words: string) => {
    escaped.current = false;
    of.setQuery({ ...q, words }, "idle");
    open(null);
  };
  const filter = () => (open(null), still(box.current));
  const escape = () => {
    if (edit != null || menu !== false) return open(false);
    if (q.words) return of.setQuery({ ...q, words: "" }, "now");
    escaped.current = !!q.pills.length && !escaped.current;
    if (escaped.current) return of.setQuery({ ...q, pills: q.pills.slice(0, -1) }, "now");
    still(rows.current);
  };
  const backspace = () => {
    const [el, last] = [box.current!, q.pills.at(-1)];
    const whole = !draft || (el.selectionStart === 0 && el.selectionEnd === draft.length);
    if (edit != null) return whole ? put(q.pills.toSpliced(edit, 1)) : false;
    if (q.words || !last) return false;
    setEdit(q.pills.length - 1);
    setDraft(last.value);
    open(null);
  };
  useKeys(box, {
    ArrowDown: () =>
      menu !== false
        ? setMenu([menu, Math.min(cur + 1, options.length - 1)])
        : !q.words
          ? open(null)
          : (still(rows.current), of.move(1)),
    ArrowUp: () => (menu !== false ? setMenu([menu, Math.max(cur - 1, 0)]) : false),
    Enter: () => (options[cur] && !options[cur].off ? options[cur].run() : false),
    Escape: escape,
    Backspace: backspace,
  });
  // `/` belongs to the focused pane; text fields keep it, since react-hotkeys ignores inputs for `/` (L132)
  useKeys(pane, { "/": () => still(box.current) });
  useKeys(rows, { "Shift+F": filter }); // F stays framing on spatial stages (L150)
  return (
    <div className={BAR}>
      {q.pills.map((p, i) => (
        <span key={p.field} hidden={i === edit} data-not={p.not} className={PILL}>
          {fields.find((f) => f.id === p.field)?.label ?? p.field} {p.value || "empty"}
        </span>
      ))}
      <input
        ref={(el) => {
          box.current = el;
          pane.current = el?.closest("[data-pane]") ?? null;
        }}
        role="combobox"
        aria-label="Search"
        aria-expanded={menu !== false}
        aria-controls={list}
        aria-activedescendant={menu !== false && cur >= 0 ? list + cur : undefined}
        placeholder={`${fields.map((f) => f.label).join(", ")} · ${of.shown} / ${of.total}`}
        className="min-w-16 flex-1 bg-transparent outline-none"
        value={edit == null ? q.words : draft}
        onChange={(e) => (edit == null ? type(e.target.value) : setDraft(e.target.value))}
        onClick={() => !q.words && menu === false && open(null)}
      />
      <kbd className="group-focus-within:hidden">/</kbd>
      <button type="button" onClick={filter}>
        Filter
      </button>
      {(q.words || q.pills.length > 0) && (
        <button type="button" aria-label="Clear search" onClick={() => of.setQuery(EMPTY, "now")}>
          ×
        </button>
      )}
      {menu !== false && ( // seam: menu face — completion becomes a Menu over these options when overlay lands
        <ul id={list} role="listbox" className={MENU} onPointerDown={(e) => e.preventDefault()}>
          {options.map((o, i) => (
            <li
              key={o.label}
              id={list + i}
              role="option"
              aria-selected={i === cur}
              aria-disabled={o.off}
              className={OPT}
              onClick={() => !o.off && o.run()}
            >
              {o.label} <span className="text-ink-2">{o.count}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
