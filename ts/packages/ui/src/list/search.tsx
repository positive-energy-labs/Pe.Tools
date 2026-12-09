/** Search box, pills and completion (SPEC rows 14–18; COHESION: no ghost, no caret anchoring). */
import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { EMPTY, type Collection, type Pill } from "./collection.ts";
import { useKeys } from "./keys.ts";

/** Completion: closed, the field list (row one is the typed words), or one field's values. */
export type Menu = false | null | string;
type Option = { label: string; count?: number; off?: boolean; run: () => void };
type Props<T> = {
  of: Collection<T>;
  rows: RefObject<HTMLElement | null>;
  menu: Menu;
  setMenu: (m: Menu) => void;
};

export function Search<T>({ of, rows, menu, setMenu }: Props<T>) {
  const [q, fields, list] = [of.query, of.input.fields ?? [], useId()];
  const box = useRef<HTMLInputElement>(null);
  const escaped = useRef(false); // the last Escape removed a pill, so the next one hands focus to the rows
  const [at, setAt] = useState(0);
  const [edit, setEdit] = useState<number | null>(null); // the reopened pill (L154)
  const [draft, setDraft] = useState("");
  useLayoutEffect(() => void (edit != null && box.current?.select()), [edit]);
  const open = (m: Menu) => (setMenu(m), setAt(0));
  const label = (id: string) => fields.find((f) => f.id === id)?.label ?? id;
  const put = (pills: readonly Pill[]) => (
    of.setQuery({ ...q, pills }, "now"),
    setEdit(null),
    open(false)
  );
  const field = edit == null ? menu : q.pills[edit]!.field;
  const value = (id: string, v: string, count: number): Option => ({
    label: v || "empty",
    count,
    off: count === 0, // zero-count values show disabled (L153)
    run: () => {
      const [i, pill] = [edit ?? q.pills.findIndex((p) => p.field === id), { field: id, value: v }];
      put(i < 0 ? [...q.pills, pill] : q.pills.with(i, pill)); // one pill per field, replaced in place
    },
  });
  const matches = ([v]: [string, number]) =>
    edit == null || draft === q.pills[edit]!.value || v.includes(draft);
  const top: Option[] = [
    ...(q.words ? [{ label: `“${q.words}”`, count: of.shown, run: () => open(false) }] : []),
    ...fields.map((f) => ({ label: f.label, run: () => open(f.id) })),
  ];
  const values = (f: string) => [...of.counts(f)].filter(matches).map(([v, n]) => value(f, v, n));
  const options = menu === false ? [] : field ? values(field) : top;
  const cur = Math.min(at, options.length - 1);
  const toRows = () => rows.current?.focus({ preventScroll: true });
  const escape = () => {
    if (edit != null) return (setEdit(null), open(false)); // restores the reopened pill
    if (menu !== false) return open(false);
    if (q.words) return of.setQuery({ ...q, words: "" }, "now");
    escaped.current = !!q.pills.length && !escaped.current;
    if (escaped.current) return of.setQuery({ ...q, pills: q.pills.slice(0, -1) }, "now");
    toRows();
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
  useKeys(() => box.current, {
    ArrowDown: () =>
      menu !== false
        ? setAt(Math.min(cur + 1, options.length - 1))
        : !q.words
          ? open(null)
          : (toRows(), of.move(1)),
    ArrowUp: () => (menu !== false ? setAt(Math.max(cur - 1, 0)) : false),
    Enter: () => (options[cur] && !options[cur].off ? options[cur].run() : false),
    Escape: escape,
    Backspace: backspace,
  });
  // `/` belongs to the focused pane; text fields keep it, since react-hotkeys ignores inputs for `/` (L132)
  useKeys(() => box.current?.closest<HTMLElement>("[data-pane]"), {
    "/": () => box.current?.focus({ preventScroll: true }),
  });
  const type = (words: string) => (
    (escaped.current = false),
    of.setQuery({ ...q, words }, "idle"),
    open(null)
  );
  return (
    <div className="group sticky top-0 z-3 flex min-h-(--item-h) flex-wrap items-center gap-1 bg-(--recess) px-(--item-pad-x) shadow-(--shadow-well)">
      {q.pills.map((p, i) => (
        <span
          key={p.field}
          hidden={i === edit}
          data-not={p.not}
          className="rounded-(--radius) border border-(--line-2) px-1 data-not:line-through"
        >
          {label(p.field)} {p.value || "empty"}
        </span>
      ))}
      <input
        ref={box}
        role="combobox"
        aria-label="Search"
        aria-expanded={menu !== false}
        aria-controls={list}
        aria-activedescendant={menu !== false && cur >= 0 ? `${list}${cur}` : undefined}
        placeholder={`${fields.map((f) => f.label).join(", ")} · ${of.shown} / ${of.total}`}
        className="min-w-[8ch] flex-1 bg-transparent outline-none"
        value={edit == null ? q.words : draft}
        onChange={(e) => (edit == null ? type(e.target.value) : setDraft(e.target.value))}
        onClick={() => !q.words && menu === false && open(null)}
      />
      <kbd className="group-focus-within:hidden">/</kbd>
      <button
        type="button"
        onClick={() => (open(null), box.current?.focus({ preventScroll: true }))}
      >
        Filter
      </button>
      {(q.words || q.pills.length > 0) && (
        <button type="button" aria-label="Clear search" onClick={() => of.setQuery(EMPTY, "now")}>
          ×
        </button>
      )}
      {menu !== false && ( // seam: menu face — completion becomes a Menu over these options when overlay lands
        <ul
          id={list}
          role="listbox"
          className="absolute inset-x-0 top-full bg-(--on) shadow-(--shadow-float)"
        >
          {options.map((o, i) => (
            <li
              key={o.label}
              id={`${list}${i}`}
              role="option"
              aria-selected={i === cur}
              aria-disabled={o.off || undefined}
              className="flex gap-[1ch] px-(--item-pad-x) aria-disabled:text-(--ink-mute)"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => !o.off && o.run()}
            >
              {o.label} <span className="text-(--ink-2)">{o.count}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
