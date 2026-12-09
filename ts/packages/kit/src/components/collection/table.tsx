/**
 * MasterTable (`Table`), `TableFrame`, `QueryWorkbench`, `ReadCell`, `verdictInk`, and
 * `CellNavigationProvider` on TanStack Table v9 + Virtual (`engine.ts`) & shared chrome (`row.tsx`).
 */
import {
  useTable,
  type CellSelectionState,
  type ColumnDef,
  type Header,
  type RowData,
} from "@tanstack/react-table";
import {
  ArrowDown,
  ArrowUp,
  Columns3,
  Copy,
  Filter,
  Pencil,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  Fragment,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useScopeKeys, type Chord } from "../../keys";
import { tokenRef, type Tone } from "../../lib/token";
import { cn, focusQuiet } from "../../lib/utils";
import type { Ref } from "../lang/attention";
import { Button, ButtonKind } from "../lang/button";
import { CELL_STATE_ORDER, CellHost, StateCell, cellFactsText, cellStateLabel } from "../lang/cell";
import { NarrowChip } from "../lang/chip";
import { KeyHint } from "../lang/key-hint";
import { Popover, PopoverContent, PopoverTrigger } from "../lang/popover";
import { rowRevit, rowUniqueIds } from "../lang/revit-target";
import { Scroll } from "../lang/scroll";
import { TooltipHint } from "../lang/tooltip";
import type { ValueHandle } from "../lang/value";
import {
  COLLECTION_FEATURES,
  VIRTUAL_THRESHOLD,
  appendQueryClause,
  compareValues,
  matchesTableQuery,
  quoteIfNeeded,
  resolveCollectionSource,
  resolveStateProps,
  rowDamage,
  toggleItem,
  tokenizeQuery,
  useCollectionVirtualizer,
  useTransitionDraft,
  type Column,
  type ListReading,
  type TableSelection,
  type TableState,
} from "./engine";
import {
  CollectionFeedback,
  Row,
  SearchBox,
  SectionShelf,
  isInputTarget,
  makeScopeKey,
  scrollDom,
} from "./row";

export type CellMove = "up" | "down" | "left" | "right";
export type MoveCell = (direction: CellMove) => boolean;

const CellNavigationContext = createContext<MoveCell | null>(null);
export const CellNavigationProvider = ({
  move,
  children,
}: {
  move: MoveCell;
  children: ReactNode;
}) => <CellNavigationContext value={move}>{children}</CellNavigationContext>;
export const useCellNavigation = (): MoveCell | null => useContext(CellNavigationContext);
export const verdictInk = (tone?: Tone): string => tokenRef(tone ?? "ink-2");

export function ReadCell(p: {
  value: ReactNode;
  reason?: string;
  className?: string;
  "data-tone"?: Tone;
}) {
  const cell = (
    <span
      data-tone={p["data-tone"]}
      className={cn(
        "block min-w-0 truncate px-(--item-pad-x) t-small face-mono text-ink-2",
        p.className,
      )}
    >
      {p.value}
    </span>
  );
  return p.reason ? <TooltipHint content={p.reason}>{cell}</TooltipHint> : cell;
}

export type TableProps<Row extends RowData, Data = readonly Row[]> = (
  | { rows: readonly Row[]; value?: never; rowsOf?: never }
  | { value: ValueHandle<Data>; rowsOf: (data: Data) => readonly Row[]; rows?: never }
) & {
  columns: readonly Column<Row>[];
  rowKey: (row: Row) => string;
  label: string;
  caption?: ReactNode;
  maxHeight?: string;
  empty?: ReactNode;
  activeKey?: string | null;
  visibleKeys?: readonly string[];
  onRowClick?: (row: Row) => void;
  subject?: (row: Row) => Ref;
  keep?: (row: Row) => boolean;
  state?: TableState;
  onStateChange?: (state: TableState) => void;
  status?: ListReading;
  failure?: string;
  selection?: TableSelection;
  activeColumn?: string | null;
  onActiveHidden?: (refusal: string) => void;
  onRowHover?: (row: Row | null) => void;
  rowClassName?: (row: Row) => string | undefined;
  revit?: (row: Row) => readonly number[];
  gutter?: (row: Row) => { count: number; title: string; tone?: Tone } | null;
  cellEdit?: {
    read: (row: Row, column: string) => string;
    fill: (cells: readonly { row: Row; column: string }[], text: string) => void;
  };
  workbench?: boolean;
  resizable?: boolean;
};

const EMPTY_STATE: TableState = { sorts: [], query: "" };
const FIELD =
  "h-(--control-h) min-w-0 rounded-control border border-line bg-line/20 t-small text-ink";
const CELL_CLS =
  "h-(--item-h) min-w-0 overflow-hidden hairline-b-inset p-0 align-middle outline-offset-[-2px]";
const TH_CLS = "relative h-(--item-h) hairline-b p-0 text-left role-colhead select-none";
const TH_BTN =
  "flex h-full min-h-(--item-h) w-full cursor-pointer items-center gap-1 px-(--item-pad-x) role-colhead outline-none";
const OPS = ["=", "!=", "~", ">=", "<="] as const;
const TABLE_KEYS = [
  ["Move", "Arrows"],
  ["Edit", "F2"],
  ["Multi-sort", "Shift+Click"],
] as const;
const DIR_KEYS: readonly [Chord, string, CellMove][] = [
  ["ArrowUp", "Cell up", "up"],
  ["ArrowDown", "Cell down", "down"],
  ["ArrowLeft", "Cell left", "left"],
  ["ArrowRight", "Cell right", "right"],
  ["Tab", "Next cell", "right"],
  ["Shift+Tab", "Previous cell", "left"],
  ["Shift+Enter", "Cell up", "up"],
];

const isSortable = <Row,>(col: Column<Row>) => Boolean(col.sort || ("state" in col && col.state));
const pinStyle = (locked: boolean, left: number, width?: number): CSSProperties | undefined =>
  locked || width
    ? { ...(locked ? { left: `${left}px` } : {}), ...(width ? { width: `${width}px` } : {}) }
    : undefined;
const enterEdit = (td: HTMLTableCellElement) => {
  const ed = td.querySelector<HTMLElement>("input, textarea, select, [data-cell-editor], button");
  return ed ? (ed.focus(), true) : false;
};

function stepGrid(
  r: number,
  c: number,
  maxR: number,
  maxC: number,
  dir: CellMove,
): [number, number] {
  if (dir === "up") return [Math.max(0, r - 1), c];
  if (dir === "down") return [Math.min(maxR, r + 1), c];
  if (dir === "left") return c > 0 ? [r, c - 1] : r > 0 ? [r - 1, maxC] : [r, c];
  return c < maxC ? [r, c + 1] : r < maxR ? [r + 1, 0] : [r, c];
}

function cellRange(sel: CellSelectionState, rowIds: readonly string[], colIds: readonly string[]) {
  const last = sel.at(-1);
  if (!last) return null;
  const rA = rowIds.indexOf(last.anchorRowId);
  const rB = rowIds.indexOf(last.focusRowId);
  const cA = colIds.indexOf(last.anchorColumnId);
  const cB = colIds.indexOf(last.focusColumnId);
  if (rA < 0 || rB < 0 || cA < 0 || cB < 0) return null;
  return { r0: Math.min(rA, rB), r1: Math.max(rA, rB), c0: Math.min(cA, cB), c1: Math.max(cA, cB) };
}

function buildColumnDefs<Row extends RowData>(
  columns: readonly Column<Row>[],
  resizableTable: boolean,
) {
  type ColDef = ColumnDef<typeof COLLECTION_FEATURES, Row, unknown>;
  const root: ColDef[] = [];
  for (const col of columns) {
    const leaf: ColDef = {
      id: col.key,
      header: col.label,
      accessorFn: (row) => {
        if (col.sort) return col.sort(row);
        if ("state" in col && col.state) {
          const lbl = col.word?.(row) ?? cellStateLabel(resolveStateProps(col.state(row)));
          const rank = (CELL_STATE_ORDER as readonly string[]).indexOf(lbl);
          return rank >= 0 ? rank : lbl;
        }
        if ("verdict" in col && col.verdict) return col.verdict(row)?.word ?? "";
        return col.facet?.(row) ?? col.search?.(row) ?? "";
      },
      sortFn: (a, b) => compareValues(a.getValue(col.key), b.getValue(col.key)),
      enableSorting: isSortable(col),
      enableHiding: !col.lock,
      enablePinning: Boolean(col.lock),
      enableGrouping: Boolean(col.facet),
      enableResizing: col.resizable ?? resizableTable,
    };
    const groups = col.group == null ? [] : Array.isArray(col.group) ? col.group : [col.group];
    let level = root;
    for (let i = 0; i < groups.length; i++) {
      const gId = `__grp_${groups.slice(0, i + 1).join("/")}`;
      const prev = level.at(-1);
      if (prev && "columns" in prev && prev.id === gId) level = prev.columns as ColDef[];
      else {
        const next: ColDef = { id: gId, header: groups[i]!, columns: [] };
        level.push(next);
        level = (next as unknown as { columns: ColDef[] }).columns;
      }
    }
    level.push(leaf);
  }
  return root;
}

/* ── QueryWorkbench & CellContextMenu ────────────────────────────────────────────────── */

export interface QueryWorkbenchProps<Row extends RowData> {
  columns: readonly Column<Row>[];
  state: TableState;
  onStateChange: (next: TableState) => void;
}

export function QueryWorkbench<Row extends RowData>({
  columns,
  state,
  onStateChange,
}: QueryWorkbenchProps<Row>) {
  const [open, setOpen] = useState(false);
  const [field, setField] = useState(columns[0]?.key ?? "");
  const [op, setOp] = useState<(typeof OPS)[number]>("=");
  const [val, setVal] = useState("");
  const hidden = new Set(state.hiddenColumns ?? []);
  const grouping = state.grouping ?? [];
  const tokens = tokenizeQuery(state.query);
  const count = (tokens.length ? 1 : 0) + state.sorts.length + grouping.length + hidden.size;
  const patch = (part: Partial<TableState>) => onStateChange({ ...state, ...part });
  const add = () => {
    if (!field) return;
    patch({ query: appendQueryClause(state.query, `${field}${op}${quoteIfNeeded(val.trim())}`) });
    setVal("");
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            icon={SlidersHorizontal}
            kind="framed"
            label="Query workbench"
            pressed={count > 0}
          >
            {count > 0 ? `View (${count})` : "View"}
          </Button>
        }
      />
      <PopoverContent className="flex w-80 flex-col gap-3 p-3 t-small">
        <div className="flex items-center justify-between gap-2">
          <span className="t-upper">Query &amp; columns</span>
          {count > 0 && (
            <Button
              kind="quiet"
              icon={X}
              label="Reset view"
              onClick={() =>
                onStateChange({ sorts: [], query: "", hiddenColumns: [], grouping: [] })
              }
            >
              Reset
            </Button>
          )}
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="t-upper text-ink-mute">Add filter</span>
          <div className="flex items-center gap-1">
            <select
              aria-label="Filter column"
              value={field}
              onChange={(e) => setField(e.target.value)}
              className={cn(FIELD, "flex-1 px-1")}
            >
              {columns.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter operator"
              value={op}
              onChange={(e) => setOp(e.target.value as (typeof OPS)[number])}
              className={cn(FIELD, "w-14 px-1 face-mono")}
            >
              {OPS.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <input
              type="text"
              aria-label="Filter value"
              value={val}
              placeholder="value"
              onChange={(e) => setVal(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
              className={cn(FIELD, "flex-1 px-(--control-pad-x)")}
            />
            <Button kind="framed" icon={Filter} label="Add filter" onClick={add} />
          </div>
        </div>
        {tokens.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {tokens.map((tok, i) => (
              <NarrowChip
                key={`${tok}:${i}`}
                label={tok}
                title={`Remove filter ${tok}`}
                onRemove={() => patch({ query: tokens.filter((_, idx) => idx !== i).join(" ") })}
              />
            ))}
          </div>
        )}
        <div className="flex flex-col gap-1">
          <span className="flex items-center gap-1 t-upper text-ink-mute">
            <Columns3 aria-hidden="true" className="size-3" />
            Columns
          </span>
          <div className="flex max-h-40 flex-col gap-0.5 overflow-y-auto">
            {columns.map((col) => {
              const isHidden = hidden.has(col.key);
              const isGrouped = grouping.includes(col.key);
              return (
                <div
                  key={col.key}
                  className="flex h-(--item-h) items-center justify-between gap-2 px-1"
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={!isHidden}
                      disabled={col.lock}
                      onChange={() =>
                        patch({ hiddenColumns: toggleItem(state.hiddenColumns ?? [], col.key) })
                      }
                      className="size-3.5 accent-ink"
                    />
                    <span className={cn("truncate", isHidden && "text-ink-mute")}>{col.label}</span>
                  </label>
                  {col.facet && (
                    <Button
                      kind="quiet"
                      label={isGrouped ? `Ungroup ${col.label}` : `Group by ${col.label}`}
                      pressed={isGrouped}
                      onClick={() => patch({ grouping: toggleItem(grouping, col.key) })}
                    >
                      Group
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface CellMenuTarget<Row extends RowData> {
  anchor: HTMLTableCellElement;
  column: Column<Row>;
  text: string;
  editable: boolean;
}
type MenuItem = [string, ComponentProps<typeof Button>["icon"], string, () => void, string?];

function CellContextMenu<Row extends RowData>(p: {
  target: CellMenuTarget<Row> | null;
  onClose: () => void;
  onCopy: (text: string) => void;
  onEdit?: () => void;
  onFilterClause?: (clause: string) => void;
  onSort?: (key: string, dir: "asc" | "desc") => void;
}) {
  if (!p.target) return null;
  const { anchor, column: c, text, editable } = p.target;
  const v = text.trim();
  const q = quoteIfNeeded(v);
  const flt = (k: string, disp: string, clause: string, aria = disp): MenuItem => [
    k,
    Filter,
    `${c.label} ${disp}`,
    () => p.onFilterClause?.(clause),
    `Filter ${c.label} ${aria}`,
  ];

  const groups: MenuItem[][] = [[["copy", Copy, "Copy cell", () => p.onCopy(text)]]];
  if (editable && p.onEdit) groups[0]!.push(["edit", Pencil, "Edit cell", p.onEdit]);
  if (p.onFilterClause) {
    const flts: MenuItem[] = [];
    if (v) {
      flts.push(flt("eq", `is ${v}`, `${c.key}=${q}`), flt("neq", `is not ${v}`, `${c.key}!=${q}`));
      if (Number.isFinite(Number(v.replaceAll(",", "")))) {
        flts.push(
          flt("gte", `>= ${v}`, `${c.key}>=${v}`, `at least ${v}`),
          flt("lte", `<= ${v}`, `${c.key}<=${v}`, `at most ${v}`),
        );
      }
    }
    flts.push(flt("empty", "is empty", `${c.key}=`), flt("nonempty", "is not empty", `${c.key}!=`));
    groups.push(flts);
  }
  if (c.sort && p.onSort) {
    groups.push([
      ["asc", ArrowUp, "Sort ascending", () => p.onSort!(c.key, "asc")],
      ["desc", ArrowDown, "Sort descending", () => p.onSort!(c.key, "desc")],
    ]);
  }

  return (
    <Popover open onOpenChange={(next) => !next && p.onClose()}>
      <PopoverContent
        anchor={anchor}
        side="bottom"
        align="start"
        data-list-popup=""
        data-purpose="menu"
        className="w-56 p-1.5"
      >
        <ButtonKind value="quiet">
          <div className="flex flex-col gap-0.5 t-small">
            {groups.map((items, gi) => (
              <Fragment key={gi}>
                {gi > 0 && <div role="separator" className="my-1 hairline-t" />}
                {items.map(([key, icon, display, run, aria]) => (
                  <Button
                    key={key}
                    icon={icon}
                    label={aria ?? display}
                    onClick={() => (run(), p.onClose())}
                  >
                    {display}
                  </Button>
                ))}
              </Fragment>
            ))}
            <div role="separator" className="my-1 hairline-t" />
            <details className="px-1.5 py-0.5 text-ink-2">
              <summary className="cursor-pointer select-none">Table keys</summary>
              <div className="mt-1 flex flex-col gap-1 text-ink-2">
                {TABLE_KEYS.map(([a, k]) => (
                  <div key={a} className="flex items-center justify-between gap-2">
                    <span>{a}</span>
                    <KeyHint>{k}</KeyHint>
                  </div>
                ))}
              </div>
            </details>
          </div>
        </ButtonKind>
      </PopoverContent>
    </Popover>
  );
}

/* ── GridCell & Table ────────────────────────────────────────────────────────────────── */

const SpacerRow = ({ height, colSpan }: { height: number; colSpan: number }) =>
  height > 0 ? (
    <tr data-master-spacer="" aria-hidden="true">
      <td colSpan={colSpan} style={{ height: `${height}px`, padding: 0 }} />
    </tr>
  ) : null;

function GridCell<Row extends RowData>(p: {
  cellId: string;
  row: Row;
  col: Column<Row>;
  focused: boolean;
  selected: boolean;
  style?: CSSProperties;
  lockEdge: boolean;
  moveCell: MoveCell;
  onFocus: (e: MouseEvent<HTMLTableCellElement>) => void;
  onMenu: (el: HTMLTableCellElement) => void;
  onType: (char: string) => void;
}) {
  const tdRef = useRef<HTMLTableCellElement | null>(null);
  const { col, row } = p;
  let content: ReactNode;
  if ("state" in col && col.state) {
    content = (
      <StateCell scale="row" {...resolveStateProps(col.state(row))} onNavigate={p.moveCell} />
    );
  } else if ("verdict" in col && col.verdict) {
    const v = col.verdict(row);
    if (v) {
      const badge = (
        <span className="inline-flex min-w-0 items-center gap-1.5 px-(--item-pad-x) t-small">
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: verdictInk(v.tone) }}
          />
          <span
            data-tone={v.tone === "alarm" ? "alarm" : undefined}
            className={cn("truncate", v.tone !== "alarm" && "text-ink-2")}
          >
            {v.word}
          </span>
        </span>
      );
      content = v.note ? <TooltipHint content={v.note}>{badge}</TooltipHint> : badge;
    }
  } else {
    content = col.cell(row); // Direct call preserves inline editor identity across renders.
  }

  return (
    <td
      ref={tdRef}
      role="gridcell"
      tabIndex={p.focused ? 0 : -1}
      data-master-cell=""
      data-cell-id={p.cellId}
      data-column-key={col.key}
      data-column-label={col.label}
      data-lock={col.lock ? "" : undefined}
      data-lock-edge={p.lockEdge ? "" : undefined}
      aria-selected={p.selected || undefined}
      style={p.style}
      className={cn(CELL_CLS, col.right && "text-right", col.width)}
      onClick={p.onFocus}
      onKeyDown={(e) => {
        if (
          e.target === e.currentTarget &&
          e.key.length === 1 &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          e.key !== " "
        ) {
          p.onType(e.key);
        }
      }}
      onCompositionStart={() => p.onType("")}
      onContextMenu={(e) => {
        if (isInputTarget(e.target)) return;
        e.preventDefault();
        if (tdRef.current) p.onMenu(tdRef.current);
      }}
    >
      <CellNavigationProvider move={p.moveCell}>
        <CellHost.Provider value={tdRef as RefObject<HTMLElement | null>}>
          <div className="min-w-0 truncate">{content}</div>
        </CellHost.Provider>
      </CellNavigationProvider>
    </td>
  );
}

function useTableState(controlled?: TableState, onChange?: (s: TableState) => void) {
  const [internal, setInternal] = useState<TableState>(EMPTY_STATE);
  const state = controlled ?? internal;
  const setState = useCallback(
    (next: TableState) => {
      if (controlled === undefined) setInternal(next);
      onChange?.(next);
    },
    [controlled, onChange],
  );
  return [state, setState] as const;
}

export function Table<Row extends RowData, Data = readonly Row[]>(props: TableProps<Row, Data>) {
  const { columns, rowKey, label, activeKey, activeColumn, onActiveHidden, cellEdit, gutter } =
    props;
  const {
    items: rawRows,
    reading,
    failure,
  } = resolveCollectionSource({
    items: "rows" in props ? props.rows : undefined,
    value: props.value,
    rowsOf: props.rowsOf,
    status: props.status,
    failure: props.failure,
  });

  const [state, setTableState] = useTableState(props.state, props.onStateChange);

  const [sortStatus, setSortStatus] = useState("");
  const [cellSelection, setCellSelection] = useState<CellSelectionState>([]);
  const [fillDraft, setFillDraft] = useState<string | null>(null);
  const [menuTarget, setMenuTarget] = useState<CellMenuTarget<Row> | null>(null);
  const [scrolledX, setScrolledX] = useState(false);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const clickedKeyRef = useRef<string | null>(null);

  const scopedRows = useMemo(() => {
    if (!props.visibleKeys) return rawRows;
    const set = new Set(props.visibleKeys);
    return rawRows.filter((r) => set.has(rowKey(r)));
  }, [rawRows, props.visibleKeys, rowKey]);

  const colMap = new Map(columns.map((c) => [c.key, c]));
  const columnDefs = useMemo(
    () => buildColumnDefs(columns, Boolean(props.resizable)),
    [columns, props.resizable],
  );
  const sizing = state.columnSizing ?? {};
  const lockedKeys: string[] = [];
  const lockLeft = new Map<string, number>();
  for (let i = 0, acc = gutter ? 28 : 0; i < columns.length && columns[i]!.lock; i++) {
    const key = columns[i]!.key;
    lockedKeys.push(key);
    lockLeft.set(key, acc);
    acc += sizing[key] ?? 140;
  }
  const lastLockKey = lockedKeys.at(-1);

  const table = useTable({
    features: COLLECTION_FEATURES,
    data: scopedRows as Row[],
    columns: columnDefs,
    getRowId: (row) => rowKey(row),
    columnResizeMode: "onChange",
    globalFilterFn: (row) => matchesTableQuery(row.original, state.query, columns),
    state: {
      sorting: state.sorts.map((s) => ({ id: s.key, desc: s.dir === "desc" })),
      globalFilter: state.query.trim() || undefined,
      columnVisibility: Object.fromEntries((state.hiddenColumns ?? []).map((k) => [k, false])),
      columnPinning: { start: lockedKeys, end: [] },
      grouping: state.grouping ?? [],
      columnSizing: sizing,
      cellSelection,
    },
    onCellSelectionChange: setCellSelection,
    onColumnSizingChange: (u) =>
      setTableState({ ...state, columnSizing: typeof u === "function" ? u(sizing) : u }),
  });

  const shownRows = table.getRowModel().rows;
  const visibleLeafCols = table.getVisibleLeafColumns();
  const colCount = visibleLeafCols.length + (gutter ? 1 : 0);
  const activeSel = cellSelection.at(-1);
  const focusKey = activeSel
    ? { rowId: activeSel.focusRowId, colKey: activeSel.focusColumnId }
    : shownRows[0] && visibleLeafCols[0]
      ? { rowId: shownRows[0].id, colKey: visibleLeafCols[0].id }
      : null;

  const virtualize = shownRows.length >= VIRTUAL_THRESHOLD;
  const pinnedIndices = virtualize
    ? shownRows.reduce<number[]>((acc, r, i) => {
        if (
          r.id === activeKey ||
          r.id === activeSel?.focusRowId ||
          (!r.getIsGrouped() && props.keep?.(r.original))
        )
          acc.push(i);
        return acc;
      }, [])
    : undefined;

  const { virtualizer, indices, top, bottom } = useCollectionVirtualizer({
    count: shownRows.length,
    scrollElement: scrollEl,
    enabled: virtualize,
    scrollPaddingStart: 28,
    pinnedIndices,
  });

  useEffect(() => {
    if (!scrollEl) return;
    const onScroll = () => setScrolledX(scrollEl.scrollLeft > 0);
    onScroll();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => scrollEl.removeEventListener("scroll", onScroll);
  }, [scrollEl]);

  const selectCell = useCallback((rowId: string, colKey: string, extend = false) => {
    setCellSelection((prev) =>
      extend && prev.length
        ? [{ ...prev.at(-1)!, focusRowId: rowId, focusColumnId: colKey }]
        : [
            {
              anchorRowId: rowId,
              anchorColumnId: colKey,
              focusRowId: rowId,
              focusColumnId: colKey,
            },
          ],
    );
  }, []);

  useEffect(() => {
    if (!activeKey) return;
    if (clickedKeyRef.current === activeKey) return void (clickedKeyRef.current = null);
    const rowIdx = shownRows.findIndex((r) => r.id === activeKey);
    if (rowIdx < 0) {
      onActiveHidden?.("Row is hidden by the current filter");
      return;
    }
    if (activeColumn && (state.hiddenColumns ?? []).includes(activeColumn)) {
      onActiveHidden?.(`Column ${activeColumn} is hidden`);
      return;
    }
    scrollDom(tbodyRef.current, `tr[data-key="${CSS.escape(activeKey)}"]`, {
      virtual: virtualize ? { virtualizer, index: rowIdx } : undefined,
      pulse: true,
      onFound: (tr) => {
        const td = activeColumn
          ? tr.querySelector<HTMLElement>(`td[data-column-key="${CSS.escape(activeColumn)}"]`)
          : null;
        if (td && activeColumn) {
          selectCell(activeKey, activeColumn);
          focusQuiet(td);
        }
      },
    });
  }, [
    activeKey,
    activeColumn,
    shownRows,
    state.hiddenColumns,
    virtualize,
    virtualizer,
    onActiveHidden,
    selectCell,
  ]);

  const handleSortClick = (col: Column<Row>, shift: boolean) => {
    const existing = state.sorts.find((s) => s.key === col.key);
    const dir: "asc" | "desc" = existing?.dir === "asc" ? "desc" : "asc";
    const sorts = !shift
      ? [{ key: col.key, dir }]
      : existing
        ? state.sorts.map((s) => (s.key === col.key ? { ...s, dir } : s))
        : [...state.sorts, { key: col.key, dir: "asc" as const }];
    setTableState({ ...state, sorts });
    setSortStatus(
      `Sorted by ${col.label}, ${dir === "asc" ? "ascending" : "descending"}, ${shownRows.length} rows`,
    );
  };

  const openMenu = (anchor: HTMLTableCellElement, row: Row, col: Column<Row>) =>
    setMenuTarget({
      anchor,
      column: col,
      text: cellEdit?.read(row, col.key) ?? anchor.textContent ?? "",
      editable: Boolean(cellEdit || ("state" in col && col.state)),
    });

  const moveFrom = (rIdx: number, cIdx: number, dir: CellMove): boolean => {
    if (!shownRows.length || !visibleLeafCols.length) return false;
    const [nr, nc] = stepGrid(rIdx, cIdx, shownRows.length - 1, visibleLeafCols.length - 1, dir);
    if (nr === rIdx && nc === cIdx) return false;
    const tr = shownRows[nr];
    const tc = visibleLeafCols[nc];
    if (!tr || !tc) return false;
    selectCell(tr.id, tc.id);
    scrollDom(
      tbodyRef.current,
      `tr[data-key="${CSS.escape(tr.id)}"] td[data-column-key="${CSS.escape(tc.id)}"]`,
      {
        virtual: virtualize ? { virtualizer, index: nr } : undefined,
        onFound: focusQuiet,
      },
    );
    return true;
  };

  const focusedPos = () => {
    const el = document.activeElement;
    const td =
      el instanceof Element ? el.closest<HTMLTableCellElement>("td[data-master-cell]") : null;
    const tr = td?.closest<HTMLTableRowElement>("tr[data-key]");
    if (!td || !tr) return null;
    const rIdx = shownRows.findIndex((r) => r.id === tr.getAttribute("data-key"));
    const cIdx = visibleLeafCols.findIndex((c) => c.id === td.getAttribute("data-column-key"));
    return rIdx >= 0 && cIdx >= 0
      ? { td, colKey: td.getAttribute("data-column-key")!, rIdx, cIdx }
      : null;
  };

  const gk = (
    hotkey: Chord,
    keyLabel: string,
    run: (p: NonNullable<ReturnType<typeof focusedPos>>, e: globalThis.KeyboardEvent) => boolean,
  ) =>
    makeScopeKey(hotkey, keyLabel, (e) => {
      const p = focusedPos();
      return Boolean(p && run(p, e));
    });

  useScopeKeys(
    [
      ...DIR_KEYS.map(([k, l, d]) =>
        gk(k, l, (p, e) => e.target === p.td && moveFrom(p.rIdx, p.cIdx, d)),
      ),
      gk("Enter", "Edit or move down", (p, e) =>
        e.target === p.td ? (enterEdit(p.td) || moveFrom(p.rIdx, p.cIdx, "down"), true) : false,
      ),
      gk("F2", "Edit cell", (p) => enterEdit(p.td)),
      gk("Shift+F10", "Cell menu", (p) => {
        const row = shownRows[p.rIdx];
        const col = colMap.get(p.colKey);
        return row && col && !row.getIsGrouped()
          ? (openMenu(p.td, row.original, col), true)
          : false;
      }),
    ],
    tbodyRef,
  );

  const bounds = cellRange(
    cellSelection,
    shownRows.map((r) => r.id),
    visibleLeafCols.map((c) => c.id),
  );
  const selectedCellsCount = bounds ? (bounds.r1 - bounds.r0 + 1) * (bounds.c1 - bounds.c0 + 1) : 0;

  const commitFill = () => {
    if (fillDraft != null && cellEdit && bounds) {
      const targets: { row: Row; column: string }[] = [];
      for (let r = bounds.r0; r <= bounds.r1; r++) {
        const row = shownRows[r];
        if (!row || row.getIsGrouped()) continue;
        for (let c = bounds.c0; c <= bounds.c1; c++)
          if (visibleLeafCols[c])
            targets.push({ row: row.original, column: visibleLeafCols[c]!.id });
      }
      if (targets.length) cellEdit.fill(targets, fillDraft);
    }
    setFillDraft(null);
  };

  const renderTh = (header: Header<typeof COLLECTION_FEATURES, Row, unknown>) => {
    const col = colMap.get(header.column.id);
    const sortEntry = col ? state.sorts.find((s) => s.key === col.key) : undefined;
    const SortIcon = sortEntry?.dir === "asc" ? ArrowUp : ArrowDown;
    const hDef = header.column.columnDef.header;
    const hLabel = col ? (col.header ?? col.label) : typeof hDef === "string" ? hDef : "";
    return (
      <th
        key={header.id}
        scope="col"
        colSpan={header.colSpan > 1 ? header.colSpan : undefined}
        data-column-key={col?.key}
        data-lock={col?.lock ? "" : undefined}
        data-lock-edge={col?.lock && col.key === lastLockKey ? "" : undefined}
        data-surface="artifact"
        aria-sort={sortEntry ? (sortEntry.dir === "asc" ? "ascending" : "descending") : undefined}
        style={pinStyle(
          Boolean(col?.lock),
          col ? (lockLeft.get(col.key) ?? 0) : 0,
          sizing[header.column.id],
        )}
        className={cn(TH_CLS, col?.right && "text-right", col?.width, col?.headerClassName)}
      >
        {!header.isPlaceholder &&
          (col && isSortable(col) ? (
            <button
              type="button"
              data-colhead-trigger=""
              aria-description="Sortable"
              title={col.title}
              onClick={(e) => handleSortClick(col, e.shiftKey)}
              className={cn(TH_BTN, col.right && "justify-end")}
            >
              <span className="truncate">{hLabel}</span>
              {sortEntry && (
                <span
                  aria-hidden="true"
                  className="inline-flex shrink-0 items-center gap-0.5 text-ink"
                >
                  <SortIcon className="size-3" />
                  {state.sorts.length > 1 && (
                    <sup className="face-mono">{state.sorts.indexOf(sortEntry) + 1}</sup>
                  )}
                </span>
              )}
            </button>
          ) : (
            <span
              title={col?.title}
              className={cn(
                "flex h-full items-center truncate px-(--item-pad-x)",
                col?.right && "justify-end",
              )}
            >
              {hLabel}
            </span>
          ))}
        {header.column.getCanResize() && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={`Resize ${col?.label ?? header.column.id}`}
            onMouseDown={header.getResizeHandler()}
            onTouchStart={header.getResizeHandler()}
            className="absolute inset-y-0 right-0 w-1 cursor-col-resize hover:bg-line-2"
          />
        )}
      </th>
    );
  };

  const renderRow = (rowIndex: number) => {
    const row = shownRows[rowIndex]!;
    if (row.getIsGrouped()) {
      const gv = row.groupingValue;
      const gLabel = typeof gv === "string" || typeof gv === "number" ? String(gv) : "";
      return (
        <tr key={row.id} data-index={rowIndex} data-surface="artifact">
          <td colSpan={colCount} className="hairline-b p-0">
            <SectionShelf
              label={gLabel}
              count={row.subRows.length}
              expanded={row.getIsExpanded()}
              onToggle={() => row.toggleExpanded()}
            />
          </td>
        </tr>
      );
    }
    const orig = row.original;
    const gInfo = gutter?.(orig);
    return (
      <Row
        key={row.id}
        as="tr"
        data-key={row.id}
        data-index={rowIndex}
        active={activeKey != null && row.id === activeKey}
        damage={rowDamage(orig, columns)}
        subject={props.subject?.(orig)}
        revit={props.revit?.(orig) ?? rowRevit(orig, row.id)}
        uniqueIds={rowUniqueIds(orig)}
        className={props.rowClassName?.(orig)}
        onClick={() => {
          clickedKeyRef.current = row.id;
          props.onRowClick?.(orig);
        }}
        onMouseEnter={() => props.onRowHover?.(orig)}
        onMouseLeave={() => props.onRowHover?.(null)}
      >
        {Boolean(gutter) && (
          <td
            data-master-gutter=""
            className="h-(--item-h) w-7 hairline-b-inset px-1 text-center face-mono t-small"
            data-tone={gInfo?.tone}
          >
            {gInfo && (
              <TooltipHint content={gInfo.title}>
                <span>{gInfo.count}</span>
              </TooltipHint>
            )}
          </td>
        )}
        {row.getVisibleCells().map((cell, colIndex) => {
          const col = colMap.get(cell.column.id);
          return col ? (
            <GridCell
              key={cell.id}
              cellId={cell.id}
              row={orig}
              col={col}
              focused={focusKey?.rowId === row.id && focusKey?.colKey === col.key}
              selected={cell.getIsSelected()}
              style={pinStyle(Boolean(col.lock), lockLeft.get(col.key) ?? 0, sizing[col.key])}
              lockEdge={Boolean(col.lock && col.key === lastLockKey)}
              moveCell={(dir) => moveFrom(rowIndex, colIndex, dir)}
              onFocus={(e) => selectCell(row.id, col.key, e.shiftKey)}
              onMenu={(el) => openMenu(el, orig, col)}
              onType={(char) => {
                if (selectedCellsCount > 1 && cellEdit) return setFillDraft(char);
                const td = tbodyRef.current?.querySelector<HTMLTableCellElement>(
                  `td[data-cell-id="${CSS.escape(cell.id)}"]`,
                );
                if (td) enterEdit(td);
              }}
            />
          ) : null;
        })}
      </Row>
    );
  };

  const renderReadout = (sel: CellSelectionState) => {
    const last = sel.at(-1);
    const col = last ? colMap.get(last.focusColumnId) : undefined;
    const row = last ? shownRows.find((r) => r.id === last.focusRowId) : undefined;
    if (!col || !row || row.getIsGrouped() || !("state" in col) || !col.state) return null;
    const resolved = resolveStateProps(col.state(row.original));
    const facts = cellFactsText(resolved);
    return (
      <div
        data-surface="artifact"
        className="flex h-(--item-h) items-center gap-2 hairline-t px-(--item-pad-x) t-small text-ink-2"
      >
        <span className="shrink-0 face-mono text-ink">{col.label}</span>
        <span className="shrink-0 t-upper">
          {col.word?.(row.original) ?? cellStateLabel(resolved)}
        </span>
        {Boolean(facts) && <span className="min-w-0 truncate">{facts}</span>}
      </div>
    );
  };

  const headerGroups = table.getHeaderGroups();

  return (
    <div className="flex min-h-0 min-w-0 flex-col">
      {Boolean(props.workbench) && (
        <div className="flex items-center justify-end gap-1 hairline-b px-(--item-pad-x) py-1">
          <QueryWorkbench columns={columns} state={state} onStateChange={setTableState} />
        </div>
      )}

      <Scroll
        ref={setScrollEl}
        axis="both"
        maxHeight={props.maxHeight}
        data-table-scroll=""
        data-scrolled-x={scrolledX ? "" : undefined}
        className="w-full"
      >
        <table
          data-table=""
          role="grid"
          aria-label={label}
          aria-rowcount={shownRows.length}
          aria-colcount={colCount}
          className="w-full border-separate border-spacing-0 table-fixed"
        >
          {props.caption != null && (
            <caption className="px-(--item-pad-x) py-1 text-left role-titlebar">
              {props.caption}
            </caption>
          )}
          <thead>
            {headerGroups.map((hg) => (
              <tr key={hg.id}>
                {Boolean(gutter && hg.depth === headerGroups.length - 1) && (
                  <th
                    scope="col"
                    data-master-gutter=""
                    data-surface="artifact"
                    className="h-(--item-h) w-7 hairline-b p-0"
                  />
                )}
                {hg.headers.map(renderTh)}
              </tr>
            ))}
          </thead>
          <tbody ref={tbodyRef}>
            <SpacerRow height={top} colSpan={colCount} />
            {indices.map(renderRow)}
            <SpacerRow height={bottom} colSpan={colCount} />
          </tbody>
        </table>

        <CollectionFeedback
          reading={reading}
          failure={failure}
          total={scopedRows.length}
          shown={shownRows.length}
          empty={props.empty}
          filteredLabel={state.query.trim() ? label : undefined}
          onClearFilter={
            state.query.trim() ? () => setTableState({ ...state, query: "" }) : undefined
          }
        />
      </Scroll>

      {fillDraft != null && cellEdit && (
        <div
          data-surface="artifact"
          className="flex items-center gap-2 hairline-t px-(--item-pad-x) py-1 t-small"
        >
          <span className="text-ink-2">{`Fill ${selectedCellsCount} cells:`}</span>
          <input
            autoFocus
            type="text"
            value={fillDraft}
            onChange={(e) => setFillDraft(e.target.value)}
            onKeyDown={(e) =>
              e.key === "Enter"
                ? (e.preventDefault(), commitFill())
                : e.key === "Escape" && (e.preventDefault(), setFillDraft(null))
            }
            className={cn(FIELD, "flex-1 px-(--control-pad-x)")}
          />
          <Button kind="commit" label="Apply fill" onClick={commitFill}>
            Fill
          </Button>
          <Button kind="quiet" icon={X} label="Cancel fill" onClick={() => setFillDraft(null)} />
        </div>
      )}

      {columns.some((c) => "state" in c && c.state) && (
        <table.Subscribe selector={(s) => s.cellSelection}>{renderReadout}</table.Subscribe>
      )}

      <span role="status" className="sr-only">
        {sortStatus}
      </span>

      <CellContextMenu
        target={menuTarget}
        onClose={() => setMenuTarget(null)}
        onCopy={(t) => void navigator.clipboard?.writeText(t)}
        onEdit={menuTarget?.editable ? () => menuTarget && enterEdit(menuTarget.anchor) : undefined}
        onFilterClause={
          props.onStateChange || props.workbench
            ? (clause) => setTableState({ ...state, query: appendQueryClause(state.query, clause) })
            : undefined
        }
        onSort={(key, dir) => setTableState({ ...state, sorts: [{ key, dir }] })}
      />
    </div>
  );
}

export function TableFrame<Row extends RowData, Data = readonly Row[]>({
  title,
  count,
  ...tableProps
}: TableProps<Row, Data> & { title?: ReactNode; count?: number }) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useTableState(tableProps.state, tableProps.onStateChange);
  const stateRef = useRef(state);
  stateRef.current = state;
  const draft = useTransitionDraft(state.query, (query) =>
    setState({ ...stateRef.current, query }),
  );

  return (
    <div ref={frameRef} data-surface="artifact" className="flex min-h-0 min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 hairline-b px-(--item-pad-x) py-1">
        {title != null && <span className="role-titlebar">{title}</span>}
        {count !== undefined && <span className="t-small face-mono text-ink-mute">{count}</span>}
        <SearchBox
          value={draft.draft}
          onChange={draft.set}
          onClear={() => {
            draft.reset("");
            setState({ ...state, query: "" });
          }}
          ariaLabel={`Search ${tableProps.label}`}
          placeholder={`Filter ${tableProps.label.toLowerCase()}…`}
          clearLabel="Clear filter"
          region={() => frameRef.current}
          className="ml-auto min-w-36 max-w-64"
        />
        <QueryWorkbench columns={tableProps.columns} state={state} onStateChange={setState} />
      </div>
      <Table {...tableProps} state={state} onStateChange={setState} workbench={false} />
    </div>
  );
}
