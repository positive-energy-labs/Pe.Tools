/** The List face (SPEC rows 9–12, 25, 29, 30) and what it shares with the Table face. */
import {
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type ReactNode,
} from "react";
import { EMPTY, type Collection, type Entry, type Key } from "./collection.ts";
import { useRowKeys, type Bindings } from "./keys.ts";
import { Scroll, useBody, useOwner } from "./scroll.tsx";
import { Search, type Menu } from "./search.tsx";

export type RowParts = { lead?: ReactNode; title: ReactNode; meta?: ReactNode; trail?: ReactNode };
type ListProps<T> = {
  of: Collection<T>;
  label: string;
  row: (item: T) => RowParts;
  search?: boolean;
  empty?: ReactNode;
};
export const ROW =
  "pe-row flex h-(--item-h) items-center gap-[1ch] whitespace-nowrap shadow-[inset_0_-1px_var(--line)]";
export const LANDED =
  "data-landed:outline-1 data-landed:-outline-offset-1 data-landed:outline-(--ink-2)";
const CUT = "min-w-0 overflow-hidden text-ellipsis";

/** Shared by List and Table: ids, the virtual body, row keys, first-focus cursor, heads, empty states, search. */
export function useFace<T>(of: Collection<T>, chrome: number, extra?: Bindings, cols?: number) {
  const base = useId();
  const root = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<Menu>(false);
  const body = useBody(of, chrome);
  useRowKeys(of, () => root.current, body.page, extra, cols);
  const id = (key: Key, col = "") => `${base}${encodeURIComponent(key)}${col}`;
  const focus = (e: FocusEvent<HTMLElement>) => {
    const first =
      e.target === e.currentTarget && of.cursor == null && e.target.matches(":focus-visible");
    const under = (body.v.scrollOffset ?? 0) + body.v.options.scrollPaddingStart; // below the stuck stack
    const it = body.v.getVirtualItemForOffset(under);
    if (first) of.enter(it ? it.index + +(it.start < under) : 0);
  };
  const head = (
    e: Extract<Entry<T>, { kind: "head" }>,
    i: number,
    start: number,
    title: ReactNode,
  ) => (
    <div
      key={e.node.key}
      data-stick={e.node.stick}
      className="pointer-events-none absolute inset-x-0 flex flex-col data-stick:justify-end"
      style={body.place(i, start)}
    >
      <div
        id={id(e.node.key)}
        role="option"
        aria-selected={false}
        aria-expanded={e.open}
        data-cursor={of.cursor === e.node.key || undefined}
        data-depth={e.depth}
        className={`${ROW} pe-head pointer-events-auto sticky z-1 bg-(--on) font-strong before:inline-block before:content-['›'] aria-expanded:before:rotate-90`}
        onClick={() => (of.toggle(e.node.key), body.v.scrollToIndex(i, { align: "start" }))}
      >
        <span className={`${CUT} flex-auto`}>{title}</span>
        <span className="text-(--ink-2)">{e.count}</span>
      </div>
    </div>
  );
  const empty = (none: ReactNode) =>
    of.total === 0
      ? none
      : of.shown === 0 && ( // seam: write's `Empty` (COHESION 11) draws both stories
          <p>
            0 of {of.total}{" "}
            <button type="button" onClick={() => of.setQuery(EMPTY, "now")}>
              Clear search
            </button>
          </p>
        );
  const search = (on: boolean) =>
    on && <Search of={of} rows={root} menu={menu} setMenu={setMenu} />;
  return { ...body, root, id, focus, head, empty, search, setMenu };
}

export function List<T>(p: ListProps<T>) {
  return useOwner() === undefined ? (
    <Scroll className="h-full">
      <ListBody {...p} />
    </Scroll>
  ) : (
    <ListBody {...p} />
  );
}

function ListBody<T>({ of, label, row, search, empty }: ListProps<T>) {
  const searching = !!search && of.total > 7; // the box hides on seven rows or fewer (L693)
  const f = useFace(of, +searching);
  const { note, refused, marks, subject, selection } = of.input;
  return (
    <div style={{ "--chrome": +searching } as CSSProperties}>
      {f.search(searching)}
      {f.empty(empty)}
      <div
        ref={(el) => void (f.root.current = f.body.current = el)}
        role="listbox"
        aria-label={label}
        aria-multiselectable={selection === "many" || undefined}
        aria-activedescendant={of.cursor == null ? undefined : f.id(of.cursor)}
        tabIndex={0}
        className="relative outline-none"
        style={{ height: f.v.getTotalSize() }}
        onFocus={f.focus}
      >
        {f.v.getVirtualItems().map(({ index: i, start }) => {
          const e = of.view[i]!;
          const { key, item } = e.node;
          const parts = row(item);
          if (e.kind === "head") return f.head(e, i, start, parts.title);
          const [isNote, damage] = [note?.(item), marks?.(item).damage];
          return (
            <div
              key={key}
              id={f.id(key)}
              role={isNote ? undefined : "option"}
              aria-selected={isNote ? undefined : of.selected.has(key)}
              aria-disabled={refused?.(item) ? true : undefined}
              data-subject={subject?.(item)}
              data-cursor={of.cursor === key || undefined}
              data-landed={of.landed === key || undefined}
              data-damage={damage || undefined}
              data-depth={e.depth}
              className={`${ROW} ${LANDED} absolute inset-x-0 top-0`}
              style={f.place(i, start)}
              onClick={isNote ? undefined : (ev) => of.pick(key, ev.shiftKey)}
            >
              {/* seam: overlay hint carries the refusal reason (L258) and a cut title's full text (L812) */}
              {parts.lead && <span className="flex-none">{parts.lead}</span>}
              <span className={`${CUT} pe-title flex-auto`}>{parts.title}</span>
              {parts.meta != null && (
                <span className={`${CUT} pe-meta text-(--ink-2)`}>{parts.meta}</span>
              )}
              {(parts.trail ?? damage) && <span className={CUT}>{parts.trail ?? damage}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
