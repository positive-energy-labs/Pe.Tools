import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { KeyHint } from "./key-hint";
import { List } from "./list-popup";
import { moveGroup } from "./move";
import type { CollectionOptions } from "./collection";
import type { RowState } from "./row";
import { SearchControl } from "./search-control";
import "./lang.css";
import "./find-sheet.css";

type FindRowParts = Omit<RowState, "cursor" | "selected"> & {
  lead?: ReactNode;
  label: ReactNode;
  aside?: ReactNode;
  sub?: ReactNode;
  lines?: 1 | 2;
  meta?: ReactNode;
  /** What Enter does to this row ("opens", "copies"), said on the cursor row only. */
  verb?: string;
};

/**
 * THE FIND: a held sheet hung from the app's line, over a scrim, on the `find` move. One command
 * field owns the keys and the query; the rows are the kit List, owned by that field, so arrows,
 * Enter and the cursor are the list's own. The caller ranks and groups the rows: the sheet never
 * filters (`filter: none`), because a find's order is its meaning. `head` sits between the field
 * and the rows (the shell's link bar). `inline` draws it in place, for a specimen. The cursor is a
 * plate (find-sheet.css) that glides between rows; a row's `verb` shows on it with its key.
 */
export function FindSheet<T>({
  label,
  query,
  onQuery,
  select,
  placeholder,
  head,
  hint,
  items,
  keyOf,
  labelOf,
  groupOf,
  groupCap,
  row,
  onPick,
  onClose,
  empty,
  noMatch,
  inline,
}: Pick<CollectionOptions<T>, "keyOf" | "labelOf" | "groupOf" | "groupCap"> & {
  label: string;
  query: string;
  onQuery: (query: string) => void;
  /** Bump to select the field's whole text (the shell's `Ctrl+L`: copy it, or paste over it). */
  select?: number;
  placeholder: string;
  head?: ReactNode;
  /** A key hint at the field's end (Esc). */
  hint?: ReactNode;
  items: readonly T[];
  row: (item: T) => FindRowParts;
  onPick: (item: T) => void;
  onClose: () => void;
  empty: ReactNode;
  noMatch: string;
  inline?: boolean;
}) {
  const [input, setInput] = useState<HTMLInputElement | null>(null);
  const sheet = useRef<HTMLElement>(null);
  const [list, setList] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!input || inline) return;
    input.focus({ preventScroll: true });
    input.select();
  }, [input, inline, select]);
  // The List owns its listbox; the plate is portalled into it so it scrolls with the rows.
  useEffect(
    () => setList(sheet.current?.querySelector<HTMLElement>('[role="listbox"]') ?? null),
    [],
  );
  const body = (
    <section
      ref={sheet}
      role={inline ? undefined : "dialog"}
      aria-modal={inline ? undefined : true}
      aria-label={label}
      data-find=""
      data-inline={inline || undefined}
      style={inline ? undefined : { viewTransitionName: moveGroup.find }}
      // Focus never leaves the sheet for the page under it: Tab stays in the field.
      onKeyDown={(event) => {
        if (event.key === "Tab") event.preventDefault();
      }}
    >
      <SearchControl face="bar" data-find-field="" trail={hint}>
        <input
          ref={setInput}
          aria-label={`${label}: search, or paste a link`}
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-ink-2"
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
      </SearchControl>
      {head}
      <List<T>
        aria-label={label}
        owner={input}
        query={query}
        filter="none"
        items={items}
        keyOf={keyOf}
        labelOf={labelOf}
        groupOf={groupOf}
        groupCap={groupCap}
        groupCounts={false}
        maxHeight="min(28rem, 60dvh)"
        empty={empty}
        noMatch={noMatch}
        row={(item) => {
          const { verb, meta, ...parts } = row(item);
          return {
            ...parts,
            meta: verb ? (
              <>
                {meta}
                <span data-find-verb="">
                  <KeyHint>Enter</KeyHint>
                  {verb}
                </span>
              </>
            ) : (
              meta
            ),
          };
        }}
        onPick={(item) => onPick(item)}
        onEscape={onClose}
      />
      {list && createPortal(<Plate list={list} />, list)}
    </section>
  );
  if (inline) return body;
  return (
    // Its own light scrim (lang.css), not `.bg-scrim`: the find is a glance over the work, not a
    // modal that takes it away.
    <div
      data-find-scrim=""
      onPointerDown={(event) => event.target === event.currentTarget && onClose()}
    >
      {body}
    </div>
  );
}

/**
 * The cursor's plate: one element under the rows, moved to the cursor row's box. It glides when the
 * cursor moves among the same rows (an arrow, a pointer) and snaps when the rows change (typing),
 * so a query never drags it across the list.
 */
function Plate({ list }: { list: HTMLElement }) {
  const plate = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const place = (glide: boolean) => {
      const el = plate.current;
      const row = list.querySelector<HTMLElement>(".dl-row[data-cursor]");
      if (!el) return;
      el.toggleAttribute("data-shown", !!row);
      if (!row) return;
      el.toggleAttribute("data-glide", glide && el.hasAttribute("data-placed"));
      el.style.translate = `0 ${row.offsetTop}px`;
      el.style.height = `${row.offsetHeight}px`;
      el.setAttribute("data-placed", "");
    };
    place(false);
    const watch = new MutationObserver((records) =>
      place(records.every((record) => record.type === "attributes")),
    );
    watch.observe(list, { subtree: true, childList: true, attributeFilter: ["data-cursor"] });
    return () => watch.disconnect();
  }, [list]);
  return <span ref={plate} aria-hidden data-find-plate="" />;
}
