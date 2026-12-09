/** The Table face (SPEC rows 31–37): a `grid` over the same collection; sort is the collection's, filters are pills. */
import type { CSSProperties, ReactNode } from "react";
import type { Collection } from "./collection.ts";
import { LANDED, ROW, useFace } from "./list.tsx";
import { Scroll, useOwner } from "./scroll.tsx";

export type Column<T> = {
  field: string;
  cell: (item: T) => ReactNode;
  width?: string;
  lock?: true;
  damage?: (item: T) => string | null;
};
type TableProps<T> = {
  of: Collection<T>;
  label: string;
  columns: readonly Column<T>[];
  /** Opens a cell's context menu anchored to the cell (COHESION 15). seam: menu face builds `cellMenu` on this. */
  onCellMenu?: (anchor: Element, item: T, field: string) => void;
};
const GLYPH = { ascending: " ↑", descending: " ↓", none: "" } as const;
const CELL = "truncate px-(--item-pad-x) data-lock:sticky data-lock:left-0 data-lock:bg-(--on)";

export function Table<T>(p: TableProps<T>) {
  return useOwner() === undefined ? (
    <Scroll className="h-full">
      <TableBody {...p} />
    </Scroll>
  ) : (
    <TableBody {...p} />
  );
}

function TableBody<T>({ of, label, columns, onCellMenu }: TableProps<T>) {
  const name = (id: string) => of.input.fields?.find((f) => f.id === id)?.label ?? id;
  const menu = (cell: Element | null | undefined) => {
    const e =
      of.view[of.index.get(cell?.closest<HTMLElement>("[role=row]")?.dataset.key ?? "") ?? -1];
    if (!cell || !e || !onCellMenu) return false;
    onCellMenu(cell, e.node.item, (cell as HTMLElement).dataset.field!);
  };
  const keyMenu = (): boolean | void =>
    menu(f.root.current?.querySelector("[role=gridcell][data-cursor]"));
  const box = () => f.root.current?.parentElement?.querySelector("input");
  const filter = (): void => (f.setMenu(null), box()?.focus({ preventScroll: true })); // F stays framing (L150)
  // seam: Enter hands the cell to write's state cell (L903); until it lands Enter picks the row
  const f = useFace(
    of,
    2,
    { "Shift+F": filter, "Shift+F10": keyMenu, ContextMenu: keyMenu },
    columns.length,
  );
  const sorted = (field: string) =>
    of.sort?.field !== field ? undefined : of.sort.dir === "asc" ? "ascending" : "descending";
  const press = (field: string) =>
    of.setSort(
      of.sort?.field !== field
        ? { field, dir: "asc" }
        : of.sort.dir === "asc"
          ? { field, dir: "desc" }
          : null,
    );
  const cols = {
    "--cols": columns.map((c) => c.width ?? "minmax(8ch, 1fr)").join(" "),
    "--chrome": 2,
  };
  return (
    <div className="w-max min-w-full" style={cols as CSSProperties}>
      {f.search(true)}
      <div
        ref={f.root}
        role="grid"
        aria-label={label}
        aria-activedescendant={of.cursor == null ? undefined : f.id(of.cursor, String(of.col))}
        tabIndex={0}
        className="outline-none"
        onFocus={f.focus}
        onContextMenu={(e) =>
          menu((e.target as Element).closest("[role=gridcell]")) === false || e.preventDefault()
        }
      >
        <div
          role="row"
          className="sticky top-(--item-h) z-2 grid h-(--item-h) grid-cols-(--cols) bg-(--on)"
        >
          {columns.map((c) => (
            <div
              key={c.field}
              role="columnheader"
              aria-sort={sorted(c.field)}
              data-lock={c.lock}
              className={CELL}
            >
              <button
                type="button"
                className="border border-transparent text-(--ink-2) hover:border-(--line-2)"
                onClick={() => press(c.field)}
              >
                {name(c.field)}
                {GLYPH[sorted(c.field) ?? "none"]}
              </button>
              {/* seam: menu face — the column picker (values, `not`, `empty`, sort rows) opens from this head */}
            </div>
          ))}
        </div>
        {f.empty(null)}
        <div ref={f.body} className="relative" style={{ height: f.v.getTotalSize() }}>
          {f.v.getVirtualItems().map(({ index: i, start }) => {
            const e = of.view[i]!;
            const { key, item } = e.node;
            if (e.kind === "head") return f.head(e, i, start, columns[0]?.cell(item));
            const damage =
              of.input.marks?.(item).damage ?? columns.map((c) => c.damage?.(item)).find(Boolean); // hidden columns roll up too
            return (
              <div
                key={key}
                ref={f.v.measureElement}
                data-index={i}
                data-key={key}
                role="row"
                aria-selected={of.selected.has(key)}
                data-subject={of.input.subject?.(item)}
                data-damage={damage || undefined}
                data-landed={of.landed === key || undefined}
                className={`${ROW} ${LANDED} absolute inset-x-0 top-0 grid grid-cols-(--cols)`}
                style={f.place(i, start)}
              >
                {columns.map((c, k) => (
                  <div
                    key={c.field}
                    id={f.id(key, String(k))}
                    role="gridcell"
                    data-field={c.field}
                    data-label={name(c.field)}
                    data-lock={c.lock}
                    data-damage={c.damage?.(item) || undefined}
                    data-cursor={(of.cursor === key && of.col === k) || undefined}
                    className={CELL}
                    onClick={(ev) => (of.pick(key, ev.shiftKey), of.setCursor(key, k))}
                  >
                    {c.cell(item)}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
