/**
 * Compact QueryWorkbench (filter/sort/group/column-visibility popover) and lazily mounted
 * CellContextMenu for Table — directly editing TableState on the unified TanStack core.
 */
import type { RowData } from "@tanstack/react-table";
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
import { useState } from "react";
import { cn } from "../../lib/utils";
import { Button, ButtonKind } from "../lang/button";
import { NarrowChip } from "../lang/chip";
import { KeyHint, SelectInRevitIcon, SelectionBoxKey } from "../lang/key-hint";
import { Popover, PopoverContent, PopoverTrigger } from "../lang/popover";
import { tokenizeQuery, type Column, type TableState } from "./engine";
import "./collection.css";

function appendClause(query: string, clause: string): string {
  const parts = tokenizeQuery(query);
  return [...parts, clause].join(" ");
}

function quoteIfNeeded(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}

/* ── QueryWorkbench ──────────────────────────────────────────────────────────────────── */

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
  const [op, setOp] = useState<"=" | "!=" | "~" | ">=" | "<=">("=");
  const [val, setVal] = useState("");

  const hidden = new Set(state.hiddenColumns ?? []);
  const grouping = state.grouping ?? [];
  const activeCount =
    (state.query.trim() ? 1 : 0) + state.sorts.length + grouping.length + hidden.size;

  const addFilter = () => {
    if (!field) return;
    const clause = `${field}${op}${quoteIfNeeded(val.trim())}`;
    onStateChange({ ...state, query: appendClause(state.query, clause) });
    setVal("");
  };

  const toggleHidden = (key: string) => {
    const next = new Set(hidden);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    onStateChange({ ...state, hiddenColumns: [...next] });
  };

  const toggleGroup = (key: string) => {
    const next = grouping.includes(key) ? grouping.filter((k) => k !== key) : [...grouping, key];
    onStateChange({ ...state, grouping: next });
  };

  const clearAll = () => {
    onStateChange({ sorts: [], query: "", hiddenColumns: [], grouping: [] });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            icon={SlidersHorizontal}
            kind="framed"
            label="Query workbench"
            pressed={activeCount > 0}
          >
            {activeCount > 0 ? `View (${activeCount})` : "View"}
          </Button>
        }
      />
      <PopoverContent className="w-80 p-3">
        <div className="flex flex-col gap-3 t-small">
          <div className="flex items-center justify-between gap-2">
            <span className="t-upper">Query &amp; columns</span>
            {activeCount > 0 ? (
              <Button kind="quiet" icon={X} label="Reset view" onClick={clearAll}>
                Reset
              </Button>
            ) : null}
          </div>

          {/* Add filter clause */}
          <div className="flex flex-col gap-1.5">
            <span className="t-upper text-ink-mute">Add filter</span>
            <div className="flex items-center gap-1">
              <select
                aria-label="Filter column"
                value={field}
                onChange={(e) => setField(e.target.value)}
                className="h-(--control-h) min-w-0 flex-1 rounded-control border border-line bg-line/20 px-1 t-small text-ink"
              >
                {columns.map((col) => (
                  <option key={col.key} value={col.key}>
                    {col.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="Filter operator"
                value={op}
                onChange={(e) => setOp(e.target.value as typeof op)}
                className="h-(--control-h) w-14 rounded-control border border-line bg-line/20 px-1 face-mono t-small text-ink"
              >
                <option value="=">=</option>
                <option value="!=">!=</option>
                <option value="~">~</option>
                <option value=">=">&gt;=</option>
                <option value="<=">&lt;=</option>
              </select>
              <input
                type="text"
                aria-label="Filter value"
                value={val}
                placeholder="value"
                onChange={(e) => setVal(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addFilter();
                  }
                }}
                className="h-(--control-h) min-w-0 flex-1 rounded-control border border-line bg-line/20 px-(--control-pad-x) t-small text-ink"
              />
              <Button kind="framed" icon={Filter} label="Add filter" onClick={addFilter} />
            </div>
          </div>

          {/* Active query tokens */}
          {state.query.trim() ? (
            <div className="flex flex-wrap gap-1">
              {tokenizeQuery(state.query).map((tok, i) => (
                <NarrowChip
                  key={`${tok}:${i}`}
                  label={tok}
                  title={`Remove filter ${tok}`}
                  onRemove={() => {
                    const next = tokenizeQuery(state.query)
                      .filter((_, idx) => idx !== i)
                      .join(" ");
                    onStateChange({ ...state, query: next });
                  }}
                />
              ))}
            </div>
          ) : null}

          {/* Column visibility & grouping */}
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
                        onChange={() => toggleHidden(col.key)}
                        className="size-3.5 accent-ink"
                      />
                      <span className={cn("truncate", isHidden && "text-ink-mute")}>
                        {col.label}
                      </span>
                    </label>
                    {col.facet ? (
                      <Button
                        kind="quiet"
                        label={isGrouped ? `Ungroup ${col.label}` : `Group by ${col.label}`}
                        pressed={isGrouped}
                        onClick={() => toggleGroup(col.key)}
                      >
                        Group
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/* ── CellContextMenu (N4) ────────────────────────────────────────────────────────────── */

export interface CellMenuTarget<Row extends RowData> {
  anchor: HTMLTableCellElement;
  row: Row;
  column: Column<Row>;
  text: string;
  editable: boolean;
  revitIds?: readonly number[];
}

export function CellContextMenu<Row extends RowData>({
  target,
  onClose,
  onCopy,
  onEdit,
  onFilterClause,
  onSort,
  onRevitAction,
}: {
  target: CellMenuTarget<Row> | null;
  onClose: () => void;
  onCopy: (text: string) => void;
  onEdit?: () => void;
  onFilterClause?: (clause: string) => void;
  onSort?: (key: string, dir: "asc" | "desc") => void;
  onRevitAction?: (kind: "select" | "section-box", ids: readonly number[]) => void;
}) {
  if (!target) return null;
  const { anchor, column, text, editable, revitIds } = target;
  const trimmed = text.trim();
  const isNumeric = trimmed !== "" && Number.isFinite(Number(trimmed.replaceAll(",", "")));

  const run = (fn: () => void) => {
    fn();
    onClose();
  };

  return (
    <Popover open onOpenChange={(next) => !next && onClose()}>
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
            <Button icon={Copy} label="Copy cell" onClick={() => run(() => onCopy(text))}>
              Copy cell
            </Button>
            {editable && onEdit ? (
              <Button icon={Pencil} label="Edit cell" onClick={() => run(onEdit)}>
                Edit cell
              </Button>
            ) : null}

            {onFilterClause ? (
              <>
                <div role="separator" className="my-1 hairline-t" />
                {trimmed !== "" ? (
                  <>
                    <Button
                      icon={Filter}
                      label={`Filter ${column.label} is ${trimmed}`}
                      onClick={() =>
                        run(() => onFilterClause(`${column.key}=${quoteIfNeeded(trimmed)}`))
                      }
                    >
                      {`${column.label} is ${trimmed}`}
                    </Button>
                    <Button
                      icon={Filter}
                      label={`Filter ${column.label} is not ${trimmed}`}
                      onClick={() =>
                        run(() => onFilterClause(`${column.key}!=${quoteIfNeeded(trimmed)}`))
                      }
                    >
                      {`${column.label} is not ${trimmed}`}
                    </Button>
                    {isNumeric ? (
                      <>
                        <Button
                          icon={Filter}
                          label={`Filter ${column.label} at least ${trimmed}`}
                          onClick={() => run(() => onFilterClause(`${column.key}>=${trimmed}`))}
                        >
                          {`${column.label} >= ${trimmed}`}
                        </Button>
                        <Button
                          icon={Filter}
                          label={`Filter ${column.label} at most ${trimmed}`}
                          onClick={() => run(() => onFilterClause(`${column.key}<=${trimmed}`))}
                        >
                          {`${column.label} <= ${trimmed}`}
                        </Button>
                      </>
                    ) : null}
                  </>
                ) : null}
                <Button
                  icon={Filter}
                  label={`Filter ${column.label} is empty`}
                  onClick={() => run(() => onFilterClause(`${column.key}=`))}
                >
                  {`${column.label} is empty`}
                </Button>
                <Button
                  icon={Filter}
                  label={`Filter ${column.label} is not empty`}
                  onClick={() => run(() => onFilterClause(`${column.key}!=`))}
                >
                  {`${column.label} is not empty`}
                </Button>
              </>
            ) : null}

            {column.sort && onSort ? (
              <>
                <div role="separator" className="my-1 hairline-t" />
                <Button
                  icon={ArrowUp}
                  label="Sort ascending"
                  onClick={() => run(() => onSort(column.key, "asc"))}
                >
                  Sort ascending
                </Button>
                <Button
                  icon={ArrowDown}
                  label="Sort descending"
                  onClick={() => run(() => onSort(column.key, "desc"))}
                >
                  Sort descending
                </Button>
              </>
            ) : null}

            {revitIds?.length && onRevitAction ? (
              <>
                <div role="separator" className="my-1 hairline-t" />
                <Button
                  icon={SelectInRevitIcon}
                  label="Select in Revit"
                  onClick={() => run(() => onRevitAction("select", revitIds))}
                >
                  Select
                </Button>
                <Button
                  icon={<SelectionBoxKey />}
                  label="Selection Box in Revit"
                  onClick={() => run(() => onRevitAction("section-box", revitIds))}
                >
                  Selection Box
                </Button>
              </>
            ) : null}

            <div role="separator" className="my-1 hairline-t" />
            <details className="px-1.5 py-0.5 text-ink-2">
              <summary className="cursor-pointer select-none">Table keys</summary>
              <div className="mt-1 flex flex-col gap-1 text-ink-2">
                <div className="flex items-center justify-between gap-2">
                  <span>Move</span>
                  <KeyHint>Arrows</KeyHint>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span>Edit</span>
                  <KeyHint>F2</KeyHint>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span>Multi-sort</span>
                  <KeyHint>Shift+Click</KeyHint>
                </div>
              </div>
            </details>
          </div>
        </ButtonKind>
      </PopoverContent>
    </Popover>
  );
}
