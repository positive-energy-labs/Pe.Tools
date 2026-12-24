import {
  useId,
  useRef,
  type ComponentProps,
  type CSSProperties,
  type FocusEvent,
  type ReactNode,
} from "react";
import { Dialog, Popover } from "../overlay/popover.tsx";
import { EMPTY, type Collection, type Entry, type Key } from "./collection.ts";
import { CONTROL, useListKeys } from "./keys.ts";
import { Scroll, useBody, useOwner } from "./scroll.tsx";

export type RowParts = { title: ReactNode; failed?: boolean } & {
  [slot in "lead" | "sub" | "meta" | "trail"]?: ReactNode;
};
export type Column<T> = {
  field: string;
  cell: (item: T) => ReactNode;
  width?: string;
  align?: "end";
  damage?: (item: T) => string | null;
};
type Words = { label: string; placeholder?: string };
type Base<T> = { of: Collection<T>; label: string; empty?: ReactNode };
type ListProps<T> = Base<T> & {
  row: (item: T) => RowParts;
  search?: boolean | "always" | Words;
};
type TableProps<T> = Base<T> & { columns: readonly Column<T>[]; search?: Words };
const CUT = "min-w-0 truncate";
const cell = (align?: "end") => `${CUT} px-gutter ${align ? "text-end" : ""}`;
const ARIA = { asc: "ascending", desc: "descending", none: undefined } as const;
const ROW = "min-h-row items-center border-b border-line whitespace-nowrap";
const HEAD = `${ROW} flex gap-2 group pe-head pointer-events-auto sticky bg-(--on) font-strong`;
const BODY_ROW = `${ROW} absolute inset-x-0 top-0`;
const RIDE = "pointer-events-none absolute inset-x-0 top-0";
const BAR =
  "pe-bar sticky top-0 flex min-h-row items-center gap-1 bg-(--recess) px-gutter shadow-(--shadow-well)";
const SUB = "line-clamp-2 whitespace-normal text-ink-2";
const FOLD = (
  <i data-fold className="inline-block group-aria-expanded:rotate-90">
    ›
  </i>
);
const still = (el?: HTMLElement | null) => el?.focus({ preventScroll: true });

function Owned<T>(p: ListProps<T> | TableProps<T>) {
  const face = <Face {...p} />;
  return useOwner() === undefined ? <Scroll className="h-full">{face}</Scroll> : face;
}
export const List: <T>(p: ListProps<T>) => ReactNode = Owned;
export const Table: <T>(p: TableProps<T>) => ReactNode = Owned;

function Face<T>(p: Base<T> & Partial<ListProps<T> & Pick<TableProps<T>, "columns">>) {
  const { of, row, columns: cols } = p;
  const [s, said] = [p.search, typeof p.search === "object" ? p.search : { label: "Search" }];
  const search = !!cols || (!!s && (s !== true || of.total > 7));
  const [base, root, box] = [useId(), useRef<HTMLDivElement>(null), useRef<HTMLInputElement>(null)];
  const pane = useRef<HTMLElement | null>(null);
  const f = useBody(of, +search + +!!cols);
  const { refused, marks, subject, selection, fields } = of.input;
  const [q, at] = [of.query, of.view[of.index.get(of.cursor ?? "") ?? -1]];
  const id = (key: string) => `${base}${encodeURIComponent(key)}`;
  const dir = (field: string) => (of.sort?.field === field ? of.sort.dir : undefined);
  const press = (field: string) =>
    of.setSort(dir(field) === "desc" ? null : { field, dir: dir(field) ? "desc" : "asc" });
  const fold = (e: Entry<T>) => e.kind === "head" && !subject?.(e.node.item);
  const side = (open: boolean) => () =>
    at?.kind === "head" && at.open !== open && of.toggle(at.node.key);
  useListKeys(root, {
    ArrowDown: () => of.move(1),
    ArrowUp: () => of.move(-1),
    PageDown: () => of.move(f.page()),
    PageUp: () => of.move(-f.page()),
    Home: () => of.move(-Infinity),
    End: () => of.move(Infinity),
    ArrowRight: side(true),
    ArrowLeft: side(false),
    Enter: () => (at ? (fold(at) ? of.toggle(at.node.key) : of.pick(at.node.key)) : false),
    Space: () => (at && selection === "many" ? of.flip(at.node.key) : false),
  });
  useListKeys(box, {
    ArrowDown: () => (still(root.current), of.move(1)),
    Enter: () => of.view.some((e) => e.kind === "row" && (of.pick(e.node.key), true)),
    Escape: () => !!q.keywords && of.setQuery({ ...q, keywords: "" }, "now"),
  });
  useListKeys(pane, { "/": () => still(box.current) });
  const focus = (e: FocusEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget || of.cursor != null || !e.target.matches(":focus-visible"))
      return;
    const under = (f.v.scrollOffset ?? 0) + f.v.options.scrollPaddingStart;
    const it = f.v.getVirtualItemForOffset(under);
    const i = Math.min(it ? it.index + +(it.start < under) : 0, of.view.length - 1);
    of.setCursor(of.view[i]?.node.key ?? null);
  };
  const body = `${BODY_ROW} ${cols ? "grid grid-cols-(--cols)" : "pe-item flex gap-2"}`;
  const frame = {
    "--chrome": +search + +!!cols,
    "--cols": cols?.map((c) => c.width ?? "minmax(8ch, 1fr)").join(" "),
  };
  return (
    <div className={cols && "w-max min-w-full"} style={frame as CSSProperties}>
      {search && (
        <div className={BAR}>
          <input
            ref={(el) => {
              box.current = el;
              pane.current = el?.closest("[data-pane]") ?? null;
            }}
            {...{ type: "search", "aria-label": said.label, placeholder: said.placeholder }}
            data-control
            className="min-w-16 flex-1"
            value={q.keywords}
            onChange={(e) => of.setQuery({ ...q, keywords: e.target.value }, "idle")}
          />
          <span className="text-ink-2">{`${of.shown} / ${of.total}`}</span>
        </div>
      )}
      <div
        ref={root}
        role={cols ? "grid" : "listbox"}
        aria-label={p.label}
        aria-multiselectable={selection === "many" || undefined}
        aria-activedescendant={of.cursor == null ? undefined : id(of.cursor)}
        tabIndex={0}
        className="pe-rows"
        onFocus={focus}
      >
        {cols && (
          <div
            role="row"
            className="pe-cols sticky top-row grid h-row grid-cols-(--cols) bg-(--on)"
          >
            {cols.map(({ field, align }) => (
              <div
                key={field}
                role="columnheader"
                aria-sort={ARIA[dir(field) ?? "none"]}
                className={cell(align)}
              >
                <button
                  {...{ type: "button", onClick: () => press(field) }}
                  disabled={!fields?.some((x) => x.id === field)}
                  className="border border-transparent text-ink-2 enabled:hover:border-line-2"
                >
                  {fields?.find((x) => x.id === field)?.label ?? field}
                  {{ asc: " ↑", desc: " ↓", none: "" }[dir(field) ?? "none"]}
                </button>
              </div>
            ))}
          </div>
        )}
        <div ref={f.body} className="relative" style={{ height: f.v.getTotalSize() }}>
          {f.v.getVirtualItems().map(({ index: i, start }) => {
            const e = of.view[i]!;
            const { key, item } = e.node;
            const head = e.kind === "head" ? e : null;
            const no = !head && refused?.(item);
            const bad =
              !head && (marks?.(item).damage ?? cols?.map((c) => c.damage?.(item)).find(Boolean));
            const parts: RowParts | undefined = head
              ? {
                  lead: FOLD,
                  title: row?.(item).title ?? cols?.[0]?.cell(item),
                  meta: head.count,
                }
              : row?.(item);
            const el = (
              <div
                key={key}
                ref={head ? undefined : f.v.measureElement}
                data-index={i}
                id={id(key)}
                role={cols && !head ? "row" : "option"}
                aria-selected={!head && of.selected.has(key)}
                aria-expanded={head?.open}
                aria-disabled={no ? true : undefined}
                aria-description={no || undefined}
                data-hint={no || undefined}
                data-subject={subject?.(item)}
                data-failed={parts?.failed || undefined}
                data-cursor={of.cursor === key || undefined}
                data-landed={of.landed === key || undefined}
                data-damage={bad || undefined}
                data-depth={e.depth}
                className={head ? HEAD : body}
                style={head ? undefined : f.place(i, start)}
                onClick={(ev) => {
                  const t = ev.target as Element;
                  if (t.closest(CONTROL)) return;
                  if (!head || (subject?.(item) && !t.closest("[data-fold]")))
                    return of.pick(key, ev.shiftKey);
                  of.toggle(key);
                  f.v.scrollToIndex(i, { align: "start" });
                }}
              >
                {parts ? (
                  <>
                    {parts.lead && <span className="flex-none">{parts.lead}</span>}
                    <span className={`pe-title ${CUT} flex-auto`} data-cut>
                      {parts.title}
                      {parts.sub && <span className={SUB}>{parts.sub}</span>}
                    </span>
                    {parts.meta != null && (
                      <span className={`pe-meta ${CUT} text-ink-2`}>{parts.meta}</span>
                    )}
                    {(parts.trail ?? bad) && <span className={CUT}>{parts.trail ?? bad}</span>}
                  </>
                ) : (
                  cols?.map((c) => (
                    <div key={c.field} role="gridcell" className={cell(c.align)}>
                      {c.cell(item)}
                    </div>
                  ))
                )}
              </div>
            );
            return head ? (
              <div key={key} className={RIDE} style={f.place(i, start)}>
                {el}
              </div>
            ) : (
              el
            );
          })}
        </div>
      </div>
      {of.total === 0
        ? p.empty
        : of.shown === 0 && (
            <p>
              0 of {of.total}{" "}
              <button type="button" onClick={() => of.setQuery({ ...EMPTY, v: q.v }, "now")}>
                Clear search
              </button>
            </p>
          )}
    </div>
  );
}

export function Palette<T>(p: ListProps<T> & Shut & { children?: ReactNode }) {
  const face = (
    <div className={`flex min-h-0 max-w-full flex-col gap-1 ${p.id ? "max-h-96 w-128" : "flex-1"}`}>
      <Scroll className="min-h-0 flex-1">
        <List {...p} search={p.search ?? "always"} />
      </Scroll>
      {p.children}
    </div>
  );
  if (!p.id) return face;
  return (
    <Dialog {...{ id: p.id, heading: p.label, dismiss: "any", onClose: p.onClose }}>{face}</Dialog>
  );
}

type Shut = { id?: string; onClose?: () => void };
type Trigger = ComponentProps<typeof Popover>["trigger"];

export function Menu<T>(p: ListProps<T> & Shut & { search?: true; trigger?: Trigger }) {
  const [root, { of }] = [useRef<HTMLDivElement>(null), p];
  const pick = (key: Key, range?: boolean) => {
    if (!of.input.refused?.(of.view[of.index.get(key)!]!.node.item))
      root.current?.closest<HTMLElement>("[popover]")?.hidePopover();
    of.pick(key, range);
  };
  const enter = (open: boolean) => {
    if (!open) p.onClose?.();
    const keyed = document.activeElement?.matches(":focus-visible") && "[role=listbox]";
    const into = p.search ? "input, [role=listbox]" : keyed;
    if (open && into) still(root.current?.querySelector<HTMLElement>(into));
  };
  return (
    <Popover id={p.id} label={p.label} trigger={p.trigger ?? (() => null)} onToggle={enter}>
      <div
        ref={root}
        className={`flex min-h-0 flex-col ${p.search ? "w-80" : "w-56"} max-w-screen`}
      >
        <List {...p} of={{ ...of, pick }} />
      </div>
    </Popover>
  );
}
