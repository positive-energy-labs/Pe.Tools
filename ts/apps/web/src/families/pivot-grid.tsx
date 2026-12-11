import { useMention } from "@pe/web-kernel/attention";
import { subjectCode } from "@pe/host-contracts/agent/subject-ref";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { ParamCell, ReadCell, type ParamColumn, type TypeRow } from "#/families/matrix-columns";
import type {
  PivotFamily,
  PivotRow,
} from "../../../../packages/host-contracts/src/agent/families-read";
import type { FamilyCellState, MeasuredDisplayUnit } from "@pe/host-contracts/agent";
import type { ProposeFamilyCell } from "./matrix-columns";
import type { MeasuredAnswer } from "#/host/measured-parse";
import { revitFamily } from "@pe/web-kernel/revit/element-target";

const GRID = { identity: 336, type: 112, row: 24, header: 52 } as const;
const identityWidth = GRID.identity;
const OVERSCAN = 3;
/** Local stacking inside the grid's own scroller (geometry, not the app's layer ladder): corner over heads over cells. */
const Z = { corner: 3, head: 2, rowHead: 1 } as const;

export interface TypeGridEdit {
  params: ReadonlyMap<string, ParamColumn>;
  cells: Readonly<Record<string, FamilyCellState>>;
  propose: ProposeFamilyCell;
  parse?: (unit: MeasuredDisplayUnit | null | undefined, text: string) => Promise<MeasuredAnswer>;
  readOnly: boolean;
}

/** A parameter's reading in one line, one press away. */
const Metadata = ({ row }: { row: PivotRow }) => (
  <Popover>
    <PopoverTrigger
      data-control="quiet"
      aria-label={`Metadata for ${row.name}`}
      className="relative"
    >
      metadata
    </PopoverTrigger>
    <PopoverContent aria-label={`Metadata for ${row.name}`} side="bottom" align="start">
      <p>
        {row.kind} · {row.families} families · {row.filled}/{row.present} filled
      </p>
    </PopoverContent>
  </Popover>
);

/**
 * Parameters × family types: the app's own grid, not list's `Table` (rows are items there, with a
 * fixed column set; here the columns are the data, virtualized both ways under sticky heads, and every
 * cell is a write `Cell`). Keys: arrows, Home/End in the row, Ctrl+Home/End to the corners, Enter after
 * a commit moves down; a cell being edited keeps its own keys.
 */
export const TypeGrid = memo(function TypeGrid({
  rows,
  types,
  families,
  edit,
  scroller,
  landed = null,
  empty,
}: {
  rows: readonly PivotRow[];
  types: readonly TypeRow[];
  families: readonly PivotFamily[];
  edit: TypeGridEdit;
  scroller: RefObject<HTMLDivElement | null>;
  /** The cell a Work chip located: revealed, focused and outlined until the next locate (N4). */
  landed?: { row: number; col: number; n: number } | null;
  empty?: ReactNode;
}) {
  const mention = useMention();
  const [viewport, setViewport] = useState({ top: 0, left: 0, width: 900, height: 500 });
  const frame = useRef(0);
  const pendingFocus = useRef<{ row: number; col: number } | null>(null);
  const totalWidth = identityWidth + types.length * GRID.type;
  const totalHeight = GRID.header + rows.length * GRID.row;
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    setViewport((current) => {
      const next = {
        top: el.scrollTop,
        left: el.scrollLeft,
        width: el.clientWidth,
        height: el.clientHeight,
      };
      return Object.keys(next).every(
        (key) => current[key as keyof typeof current] === next[key as keyof typeof next],
      )
        ? current
        : next;
    });
  }, [scroller]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    const onScroll = () => {
      if (!frame.current)
        frame.current = requestAnimationFrame(() => {
          frame.current = 0;
          measure();
        });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer.disconnect();
      if (frame.current) cancelAnimationFrame(frame.current);
    };
  }, [scroller, measure]);
  useLayoutEffect(() => {
    measure();
  }, [rows.length, types.length, measure]);

  const rowStart = Math.max(
    0,
    Math.floor(Math.max(0, viewport.top - GRID.header) / GRID.row) - OVERSCAN,
  );
  const rowEnd = Math.min(
    rows.length,
    Math.max(
      rowStart + 1,
      Math.ceil((viewport.top + viewport.height - GRID.header) / GRID.row) + OVERSCAN,
    ),
  );
  const colStart = Math.max(
    0,
    Math.floor(Math.max(0, viewport.left - identityWidth) / GRID.type) - OVERSCAN,
  );
  const colEnd = Math.min(
    types.length,
    Math.max(
      colStart + 1,
      Math.ceil((viewport.left + viewport.width - identityWidth) / GRID.type) + OVERSCAN,
    ),
  );
  const visibleRows = rows.slice(rowStart, rowEnd);
  const visibleTypes = types.slice(colStart, colEnd);
  const groups = useMemo(() => {
    let start = 0;
    return families
      .map((family) => {
        const count = types.filter((type) => type.familyName === family.name).length;
        const group = { ...family, start, count };
        start += count;
        return group;
      })
      .filter((group) => group.count > 0);
  }, [families, types]);
  const focusPending = useCallback(() => {
    const target = pendingFocus.current;
    if (!target) return;
    const cell = scroller.current?.querySelector<HTMLElement>(
      `[data-grid-row="${target.row}"][data-grid-col="${target.col}"]`,
    );
    if (!cell) return;
    (cell.querySelector<HTMLElement>("input,button,[tabindex]") ?? cell).focus();
    pendingFocus.current = null;
  }, [scroller]);
  useLayoutEffect(focusPending, [viewport, focusPending]);
  /** Scroll the least that shows a cell beside the sticky heads, then focus it. */
  const reveal = useCallback(
    (row: number, col: number) => {
      pendingFocus.current = { row, col };
      const el = scroller.current;
      if (!el) return;
      const x = identityWidth + col * GRID.type;
      const y = GRID.header + row * GRID.row;
      const left =
        x < el.scrollLeft + identityWidth
          ? Math.max(0, x - identityWidth)
          : x + GRID.type > el.scrollLeft + el.clientWidth
            ? x + GRID.type - el.clientWidth
            : el.scrollLeft;
      const top =
        y < el.scrollTop + GRID.header
          ? Math.max(0, y - GRID.header)
          : y + GRID.row > el.scrollTop + el.clientHeight
            ? y + GRID.row - el.clientHeight
            : el.scrollTop;
      if (left !== el.scrollLeft || top !== el.scrollTop) el.scrollTo({ left, top });
      requestAnimationFrame(focusPending);
    },
    [scroller, focusPending],
  );
  /** Move from the cell holding `from` by a grid key; false when it is not a cell or not a move key. */
  const go = useCallback(
    (from: Element | null, key: string, corner = false) => {
      const at = from?.closest<HTMLElement>("[data-grid-row]");
      if (!at) return false;
      const [r, c, lastRow, lastCol] = [
        +at.dataset.gridRow!,
        +at.dataset.gridCol!,
        rows.length - 1,
        types.length - 1,
      ];
      const to = {
        ArrowUp: [r - 1, c],
        ArrowDown: [r + 1, c],
        ArrowLeft: [r, c - 1],
        ArrowRight: [r, c + 1],
        Home: corner ? [0, 0] : [r, 0],
        End: corner ? [lastRow, lastCol] : [r, lastCol],
      }[key];
      if (!to) return false;
      // A move off the edge stays put but is still the grid's key: the browser's own caret move in
      // a resting (read-only) cell would carry the page selection out of the input.
      if (to[0]! >= 0 && to[0]! <= lastRow && to[1]! >= 0 && to[1]! <= lastCol)
        reveal(to[0]!, to[1]!);
      return true;
    },
    [rows.length, types.length, reveal],
  );
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    // A cell being typed in, or a cell's open picker, keeps its own keys.
    if ((t instanceof HTMLInputElement && !t.readOnly) || t.closest("[popover]")) return;
    if (go(t, e.key, e.ctrlKey || e.metaKey)) e.preventDefault();
  };
  useLayoutEffect(() => {
    if (landed) reveal(landed.row, landed.col);
  }, [landed, reveal]);

  return (
    <div
      ref={scroller}
      className="min-h-0 flex-1 overflow-auto"
      role="grid"
      aria-label="parameters × family types"
      aria-rowcount={rows.length + 1}
      aria-colcount={types.length + 1}
      // A null scope boundary: the family heads never inherit an outer observation's scope.
      data-revit-scope="null"
      onKeyDown={keys}
    >
      <div
        style={{
          position: "relative",
          width: totalWidth,
          height: Math.max(totalHeight, viewport.height),
        }}
      >
        <div
          role="row"
          data-ground="recess"
          style={{
            position: "sticky",
            top: 0,
            zIndex: Z.head,
            width: totalWidth,
            height: GRID.header,
          }}
        >
          <div
            role="columnheader"
            className="caps border-b border-line px-2"
            data-ground="recess"
            style={{
              position: "sticky",
              left: 0,
              top: 0,
              zIndex: Z.corner,
              display: "inline-flex",
              alignItems: "end",
              width: identityWidth,
              height: GRID.header,
            }}
          >
            parameter
          </div>
          {groups
            .filter((group) => group.start < colEnd && group.start + group.count > colStart)
            .map((group) => {
              const left = Math.max(
                identityWidth + group.start * GRID.type,
                viewport.left + identityWidth,
              );
              return (
                <div
                  key={group.name}
                  role="presentation"
                  tabIndex={0}
                  data-hint={`${group.name} · right-click or BX for current placements across all types`}
                  {...revitFamily(group)}
                  className="caps truncate border-b border-l border-line px-1"
                  style={{
                    position: "absolute",
                    left,
                    top: 0,
                    width: Math.max(
                      0,
                      identityWidth +
                        Math.min(group.start + group.count, colEnd) * GRID.type -
                        left,
                    ),
                    height: 26,
                  }}
                >
                  {group.name}
                </div>
              );
            })}
          {visibleTypes.map((type, offset) => (
            <div
              key={type.key}
              role="columnheader"
              {...mention(subjectCode({ keyKind: "name", key: [type.familyName, type.typeName] }))}
              aria-colindex={colStart + offset + 2}
              aria-label={`${type.familyName} · ${type.typeName}`}
              data-hint={`${type.familyName} · ${type.typeName}`}
              className="flex items-center border-b border-l border-line px-1"
              style={{
                position: "absolute",
                left: identityWidth + (colStart + offset) * GRID.type,
                top: 26,
                width: GRID.type,
                height: 26,
              }}
            >
              <span className="min-w-0 flex-1 truncate">{type.typeName}</span>
            </div>
          ))}
        </div>
        {visibleRows.map((row, rowOffset) => {
          const rowIndex = rowStart + rowOffset;
          return (
            <div
              key={row.key}
              role="row"
              aria-rowindex={rowIndex + 2}
              style={{
                position: "absolute",
                left: 0,
                top: GRID.header + rowIndex * GRID.row,
                width: totalWidth,
                height: GRID.row,
              }}
            >
              <div
                role="rowheader"
                className="flex items-center border-b border-line"
                data-ground="recess"
                style={{
                  position: "sticky",
                  left: 0,
                  zIndex: Z.rowHead,
                  width: identityWidth,
                  height: GRID.row,
                }}
              >
                <div className="min-w-0 flex-1">
                  <ReadCell value={row.name} reason={row.key} />
                </div>
                <Metadata row={row} />
              </div>
              {visibleTypes.map((type, offset) => {
                const colIndex = colStart + offset;
                const scope = type.scopes[row.key];
                const present = scope && scope !== "Unresolved";
                const isLanded = landed?.row === rowIndex && landed.col === colIndex;
                return (
                  <div
                    key={type.key}
                    role="gridcell"
                    aria-colindex={colIndex + 2}
                    aria-label={`${row.name} · ${type.familyName} · ${type.typeName}`}
                    data-grid-row={rowIndex}
                    data-grid-col={colIndex}
                    tabIndex={-1}
                    className="flex items-center border-b border-l border-line"
                    data-landed={isLanded || undefined}
                    style={{
                      position: "absolute",
                      left: identityWidth + colIndex * GRID.type,
                      top: 0,
                      width: GRID.type,
                      height: GRID.row,
                      // The landing mark: full ink inside the cell, so neighbours never move (L3).
                      ...(isLanded && { outline: "2px solid var(--ink)", outlineOffset: -2 }),
                    }}
                  >
                    {!present ? (
                      <ReadCell value="∅" reason="parameter absent from this type" />
                    ) : edit.readOnly ? (
                      <ReadCell
                        value={type.values[row.key]?.trim() ? type.values[row.key] : "blank"}
                        reason="saved type value"
                      />
                    ) : (
                      <ParamCell
                        row={type}
                        col={edit.params.get(row.key)!}
                        cells={edit.cells}
                        propose={edit.propose}
                        parse={edit.parse}
                        onEnter={(input) => go(input, "ArrowDown")}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
        {rows.length === 0 && (
          <div
            className="p-6"
            style={{
              position: "sticky",
              left: 0,
              top: GRID.header,
              width: Math.min(viewport.width, 600),
            }}
          >
            {empty}
          </div>
        )}
      </div>
    </div>
  );
});
