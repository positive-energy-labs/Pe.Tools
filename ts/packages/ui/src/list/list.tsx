/**
 * The List and Table faces (SPEC rows 9–12, 22, 25–37): one face over the collection. A Table is the same
 * face as a `grid` whose rows are cells; its sort is the collection's and its filters are pills.
 */
import { useId, useRef, type CSSProperties, type FocusEvent, type ReactNode } from "react";
import { EMPTY, type Collection } from "./collection.ts";
import { useKeys } from "./keys.ts";
import { Scroll, useBody, useOwner } from "./scroll.tsx";
import { Search } from "./search.tsx";

export type RowParts = { lead?: ReactNode; title: ReactNode; meta?: ReactNode; trail?: ReactNode };
export type Column<T> = {
  field: string;
  cell: (item: T) => ReactNode;
  width?: string;
  lock?: true;
  damage?: (item: T) => string | null;
};
type Base<T> = { of: Collection<T>; label: string };
type ListProps<T> = Base<T> & { row: (item: T) => RowParts; search?: boolean; empty?: ReactNode };
type TableProps<T> = Base<T> & {
  columns: readonly Column<T>[];
  /** Opens a cell's context menu anchored to the cell (COHESION 15). seam: menu face builds `cellMenu` on this. */
  onCellMenu?: (anchor: Element, item: T, field: string) => void;
};
const CUT = "min-w-0 truncate";
const ARIA = { asc: "ascending", desc: "descending", none: undefined } as const;
const RING =
  "in-focus-visible:data-cursor:outline-2 in-focus-visible:data-cursor:-outline-offset-2 in-focus-visible:data-cursor:outline-(--ink)"; // only the cursor, only under keyboard focus
const ROW = `pe-row h-row items-center gap-2 border-b border-line whitespace-nowrap ${RING}`;
const HEAD = `${ROW} flex group pe-head pointer-events-auto sticky z-1 bg-(--on) font-strong`;
const BODY_ROW = `${ROW} absolute inset-x-0 top-0 data-landed:outline-1 data-landed:-outline-offset-1 data-landed:outline-(--ink-2)`;
const CELL = `${CUT} px-gutter data-lock:sticky data-lock:left-0 data-lock:bg-(--on) ${RING}`;

/** A face mounts its own `Scroll` when no ancestor owns scrolling. */
function Owned<T>(p: ListProps<T> | TableProps<T>) {
  const face = <Face {...p} />;
  return useOwner() === undefined ? <Scroll className="h-full">{face}</Scroll> : face;
}
export const List: <T>(p: ListProps<T>) => ReactNode = Owned;
export const Table: <T>(p: TableProps<T>) => ReactNode = Owned;

function Face<T>(p: Base<T> & Partial<ListProps<T> & TableProps<T>>) {
  const { of, row, columns: cols, onCellMenu } = p;
  const search = !!cols || (!!p.search && of.total > 7); // a list's box hides on seven rows or fewer (L693)
  const [base, root] = [useId(), useRef<HTMLDivElement | null>(null)];
  const f = useBody(of, +search + +!!cols);
  const { note, refused, marks, subject, selection, fields } = of.input;
  const at = of.view[of.index.get(of.cursor ?? "") ?? -1];
  const id = (key: string) => `${base}${encodeURIComponent(key)}`;
  const name = (field: string) => fields?.find((x) => x.id === field)?.label ?? field;
  const dir = (field: string) => (of.sort?.field === field ? of.sort.dir : undefined);
  const press = (field: string) =>
    of.setSort(dir(field) === "desc" ? null : { field, dir: dir(field) ? "desc" : "asc" });
  const side = (d: 1 | -1) => () =>
    at?.kind === "head"
      ? at.open !== d > 0 && of.toggle(at.node.key)
      : !!cols?.[1] && of.setCursor(of.cursor, Math.max(0, Math.min(cols.length - 1, of.col + d)));
  const menuKey = (e: KeyboardEvent) => {
    const cell = (e.target as Element).querySelector("[role=gridcell][data-cursor]");
    return (
      !!(cell && at && cols && onCellMenu) && onCellMenu(cell, at.node.item, cols[of.col]!.field)
    );
  };
  // Escape is not bound: on the rows it propagates to the overlay or pane.
  // seam: in a table, Enter hands the cell to write's state cell (L903); until it lands Enter picks the row.
  useKeys(root, {
    ArrowDown: () => of.move(1),
    ArrowUp: () => of.move(-1),
    PageDown: () => of.move(f.page()),
    PageUp: () => of.move(-f.page()),
    Home: () => of.move(-Infinity),
    End: () => of.move(Infinity),
    ArrowRight: side(1),
    ArrowLeft: side(-1),
    Enter: () => (at?.kind === "head" ? of.toggle(at.node.key) : at ? of.pick(at.node.key) : false),
    Space: () => (at && selection === "many" ? of.flip(at.node.key) : false),
    "Shift+F10": menuKey,
    ContextMenu: menuKey,
  });
  const focus = (e: FocusEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget || of.cursor != null || !e.target.matches(":focus-visible"))
      return;
    const under = (f.v.scrollOffset ?? 0) + f.v.options.scrollPaddingStart; // below the stuck stack
    const it = f.v.getVirtualItemForOffset(under);
    of.enter(it ? it.index + +(it.start < under) : 0);
  };
  const frame = {
    "--chrome": +search + +!!cols,
    "--cols": cols?.map((c) => c.width ?? "minmax(8ch, 1fr)").join(" "),
  };
  return (
    <div className={cols && "w-max min-w-full"} style={frame as CSSProperties}>
      {search && <Search of={of} rows={root} />}
      {of.total === 0
        ? p.empty
        : of.shown === 0 && ( // seam: write's `Empty` (COHESION 11) draws both stories
            <p>
              0 of {of.total}{" "}
              <button type="button" onClick={() => of.setQuery(EMPTY, "now")}>
                Clear search
              </button>
            </p>
          )}
      <div
        ref={root}
        role={cols ? "grid" : "listbox"}
        aria-label={p.label}
        aria-multiselectable={selection === "many" || undefined}
        aria-activedescendant={of.cursor == null ? undefined : id(of.cursor) + (cols ? of.col : "")}
        tabIndex={0}
        className="outline-none"
        onFocus={focus}
      >
        {cols && (
          <div role="row" className="sticky top-row z-2 grid h-row grid-cols-(--cols) bg-(--on)">
            {cols.map(({ field, lock }) => (
              <div
                key={field}
                role="columnheader"
                aria-sort={ARIA[dir(field) ?? "none"]}
                data-lock={lock}
                className={CELL}
              >
                <button
                  type="button"
                  className="border border-transparent text-ink-2 hover:border-line-2"
                  onClick={() => press(field)}
                >
                  {name(field)}
                  {{ asc: " ↑", desc: " ↓", none: "" }[dir(field) ?? "none"]}
                </button>
                {/* seam: menu face — the column picker (values, `not`, `empty`, sort rows) opens from this head */}
              </div>
            ))}
          </div>
        )}
        <div ref={f.body} className="relative" style={{ height: f.v.getTotalSize() }}>
          {f.v.getVirtualItems().map(({ index: i, start }) => {
            const e = of.view[i]!;
            const { key, item } = e.node;
            const head = e.kind === "head" ? e : null;
            const isNote = !head && note?.(item);
            const bad =
              !head && (marks?.(item).damage ?? cols?.map((c) => c.damage?.(item)).find(Boolean)); // hidden columns roll up
            const title = row?.(item).title ?? cols?.[0]?.cell(item);
            const parts: RowParts | undefined = head
              ? {
                  lead: <i className="group-aria-expanded:rotate-90">›</i>,
                  title,
                  meta: head.count,
                }
              : row?.(item);
            const el = (
              <div
                key={key}
                ref={head ? undefined : f.v.measureElement}
                data-index={i}
                id={id(key)}
                role={isNote ? undefined : cols && !head ? "row" : "option"}
                aria-selected={isNote ? undefined : !head && of.selected.has(key)}
                aria-expanded={head?.open}
                aria-disabled={!head && refused?.(item) ? true : undefined}
                data-subject={head ? undefined : subject?.(item)}
                data-cursor={((head || !cols) && of.cursor === key) || undefined}
                data-landed={of.landed === key || undefined}
                data-damage={bad || undefined}
                data-depth={e.depth}
                className={head ? HEAD : `${BODY_ROW} ${cols ? "grid grid-cols-(--cols)" : "flex"}`}
                style={head ? undefined : f.place(i, start)}
                onClick={(ev) =>
                  head
                    ? (of.toggle(key), f.v.scrollToIndex(i, { align: "start" }))
                    : of.pick(key, ev.shiftKey)
                }
              >
                {/* seam: overlay hint carries the refusal reason (L258) and a cut title's full text (L812) */}
                {parts ? (
                  <>
                    {parts.lead && <span className="flex-none">{parts.lead}</span>}
                    <span className={`pe-title ${CUT} flex-auto`}>{parts.title}</span>
                    {parts.meta != null && (
                      <span className={`pe-meta ${CUT} text-ink-2`}>{parts.meta}</span>
                    )}
                    {(parts.trail ?? bad) && <span className={CUT}>{parts.trail ?? bad}</span>}
                  </>
                ) : (
                  cols?.map((c, k) => (
                    <div
                      key={c.field}
                      id={id(key) + k}
                      role="gridcell"
                      data-label={name(c.field)}
                      data-lock={c.lock}
                      data-damage={c.damage?.(item) || undefined}
                      data-cursor={(of.cursor === key && of.col === k) || undefined}
                      className={CELL}
                      onClick={() => of.setCursor(key, k)}
                      onContextMenu={
                        onCellMenu &&
                        ((ev) => (ev.preventDefault(), onCellMenu(ev.currentTarget, item, c.field)))
                      }
                    >
                      {c.cell(item)}
                    </div>
                  ))
                )}
              </div>
            );
            return head ? (
              <div
                key={key}
                data-stick={head.node.stick}
                className="pointer-events-none absolute inset-x-0 flex flex-col data-stick:justify-end"
                style={f.place(i, start)}
              >
                {el}
              </div>
            ) : (
              el
            );
          })}
        </div>
      </div>
    </div>
  );
}
