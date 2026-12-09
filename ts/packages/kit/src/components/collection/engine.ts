/** Unified headless core for ListView, PlainList, and Table on TanStack Table v9 + Virtual. */
import type { ListSearch, Reading } from "@pe/host-contracts/agent";
import {
  cellSelectionFeature,
  columnFilteringFeature,
  columnGroupingFeature,
  columnPinningFeature,
  columnResizingFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  createExpandedRowModel,
  createFilteredRowModel,
  createGroupedRowModel,
  createSortedRowModel,
  globalFilteringFeature,
  rowExpandingFeature,
  rowSortingFeature,
  tableFeatures,
  type RowData,
} from "@tanstack/react-table";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { useCallback, useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import type { Tone } from "../../lib/token";
import { handleCellProps, type HandleCellProps } from "../lang/cell-handle";
import type { StateCellProps } from "../lang/cell-state";
import { useRowHeight } from "../lang/scroll";
import { valueRows, type ValueHandle } from "../lang/value";

export const COLLECTION_FEATURES = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  columnFilteringFeature,
  globalFilteringFeature,
  filteredRowModel: createFilteredRowModel(),
  columnGroupingFeature,
  groupedRowModel: createGroupedRowModel(),
  rowExpandingFeature,
  expandedRowModel: createExpandedRowModel(),
  columnPinningFeature,
  columnVisibilityFeature,
  columnSizingFeature,
  columnResizingFeature,
  cellSelectionFeature,
});

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const toText = (v: unknown) =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean" || typeof v === "bigint"
    ? String(v)
    : "";

export function compareValues(a: unknown, b: unknown): number {
  const aNil = a == null || a === "";
  const bNil = b == null || b === "";
  if (aNil || bNil) return Number(aNil) - Number(bNil);
  if (typeof a === "number" && typeof b === "number") {
    const aNan = Number.isNaN(a);
    const bNan = Number.isNaN(b);
    return aNan || bNan ? Number(aNan) - Number(bNan) : a - b;
  }
  return COLLATOR.compare(toText(a), toText(b));
}

export type ListReading = "ready" | "pending" | "failed";
export interface ListSearchable {
  text: readonly (string | number | null | undefined)[];
  ids?: readonly number[];
}
export interface ListFacet<T> {
  key: string;
  label: string;
  values: (item: T) => readonly string[] | string | null | undefined;
}

export function listOf<T, Item>(reading: Reading<T>, rows: (value: T) => readonly Item[]) {
  const s = reading.state;
  const src = s === "ready" ? reading.observation : s === "absent" ? undefined : reading.previous;
  const items = src === undefined ? [] : rows(src);
  const status: ListReading =
    s === "loading" || s === "stale" ? "pending" : s === "failed" ? "failed" : "ready";
  return { items, rows: items, status, failure: s === "failed" ? reading.message : undefined };
}

export function resolveCollectionSource<Row, Data>(src: {
  items?: readonly Row[];
  value?: ValueHandle<Data>;
  rowsOf?: (data: Data) => readonly Row[];
  status?: ListReading;
  failure?: string;
}): { items: readonly Row[]; reading: ListReading; failure?: string } {
  if (src.value !== undefined && src.rowsOf !== undefined) {
    const d = valueRows(src.value, src.rowsOf);
    return { items: d.items, reading: src.status ?? d.status, failure: src.failure ?? d.failure };
  }
  return { items: src.items ?? [], reading: src.status ?? "ready", failure: src.failure };
}

export interface Verdict {
  word: string;
  tone?: Tone;
  note?: string;
}
export interface ColumnBase<Row> {
  key: string;
  label: string;
  header?: ReactNode;
  group?: string | readonly string[];
  title?: string;
  headerClassName?: string;
  right?: boolean;
  width?: string;
  sort?: (row: Row) => string | number;
  facet?: (row: Row) => string;
  match?: (row: Row, value: string) => boolean;
  options?: { value: string; label: string }[];
  lock?: boolean;
  search?: (row: Row) => string;
  condition?: { kind: "text" | "number"; read: (row: Row) => string | number | null };
  resizable?: boolean;
}
export interface ValueColumn<Row> extends ColumnBase<Row> {
  cell: (row: Row) => ReactNode;
  state?: never;
  verdict?: never;
}
export interface StateColumn<Row> extends ColumnBase<Row> {
  state: (row: Row) => StateCellProps | HandleCellProps;
  word?: (row: Row) => string;
  cell?: never;
  verdict?: never;
}
export interface VerdictColumn<Row> extends ColumnBase<Row> {
  verdict: (row: Row) => Verdict | null | undefined;
  cell?: never;
  state?: never;
}
export type Column<Row> = ValueColumn<Row> | StateColumn<Row> | VerdictColumn<Row>;
export interface TableState {
  sorts: { key: string; dir: "asc" | "desc" }[];
  query: string;
  hiddenColumns?: string[];
  grouping?: string[];
  columnSizing?: Record<string, number>;
}
export interface TableSelection {
  keys: ReadonlySet<string>;
  onChange: (keys: ReadonlySet<string>) => void;
}

export const resolveStateProps = (raw: StateCellProps | HandleCellProps): StateCellProps =>
  "cell" in raw && raw.cell != null ? handleCellProps(raw) : (raw as StateCellProps);

const nonBlank = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : null);

export function rowDamage<Row>(row: Row, columns?: readonly Column<Row>[]): string | null {
  if (row && typeof row === "object") {
    const direct = nonBlank((row as { damage?: unknown }).damage);
    if (direct) return direct;
  }
  for (const col of columns ?? []) {
    if ("state" in col && col.state) {
      const dmg = nonBlank(resolveStateProps(col.state(row)).damage);
      if (dmg) return dmg;
    } else if ("verdict" in col && col.verdict) {
      const v = col.verdict(row);
      if (v?.tone === "alarm") return v.note || v.word || "alarm";
    }
  }
  return null;
}

const NUMERIC_TOKEN = /^\d+(?:\.\d+)?$/;
const NUM_IN_TEXT = /(?<![A-Za-z0-9._-])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?![A-Za-z0-9._-])/g;
const CLAUSE_RE = /^([^!=~<>"]+)(!=|>=|<=|=|~|>|<)(.*)$/;
const NUM_OPS: Record<string, (a: number, b: number) => boolean> = {
  ">": (a, b) => a > b,
  ">=": (a, b) => a >= b,
  "<": (a, b) => a < b,
  "<=": (a, b) => a <= b,
};
const unquote = (s: string) =>
  s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;

export const quoteIfNeeded = (v: string) => (/\s/.test(v) ? `"${v}"` : v);
export const tokenizeQuery = (q: string) =>
  [...q.matchAll(/(!?"[^"]*"|\S+)/g)].map((m) => m[1]!).filter(Boolean);
export const appendQueryClause = (q: string, clause: string) =>
  [...tokenizeQuery(q), clause].join(" ");
export const toggleItem = (arr: readonly string[], key: string) =>
  arr.includes(key) ? arr.filter((x) => x !== key) : [...arr, key];

export function matchesNumericWord(haystack: string, target: string): boolean {
  const want = Number(target);
  if (!Number.isFinite(want)) return false;
  for (const m of haystack.matchAll(NUM_IN_TEXT)) {
    if (Number((m[1] ?? "").replaceAll(",", "") + (m[2] ? `.${m[2]}` : "")) === want) return true;
  }
  return false;
}

function matchesToken(token: string, parts: readonly string[], ids?: readonly number[]): boolean {
  const neg = token.startsWith("!") && token.length > 1;
  const clean = unquote(neg ? token.slice(1) : token).trim();
  if (!clean) return true;
  const hit = NUMERIC_TOKEN.test(clean)
    ? Boolean(ids?.includes(Number(clean))) || parts.some((p) => matchesNumericWord(p, clean))
    : parts.some((p) => p.toLowerCase().includes(clean.toLowerCase()));
  return neg ? !hit : hit;
}

export function matchesSearchable(
  s: ListSearchable,
  keywords: string,
  pills?: ListSearch["pills"],
  facetRead?: (field: string) => readonly string[],
): boolean {
  if (pills?.length && facetRead) {
    for (const p of pills) {
      if (
        p.op !== "=" ||
        !facetRead(p.field).some((v) => v.toLowerCase() === p.value.toLowerCase())
      )
        return false;
    }
  }
  const q = keywords.trim();
  if (!q) return true;
  const parts = s.text.filter((v): v is string | number => v != null && v !== "").map(String);
  return tokenizeQuery(q).every((tok) => matchesToken(tok, parts, s.ids));
}

function colText<Row>(row: Row, col: Column<Row>): string {
  if (col.search) return col.search(row);
  if (col.facet) return col.facet(row);
  if (col.condition) return toText(col.condition.read(row));
  if (col.sort) return String(col.sort(row));
  if ("verdict" in col && col.verdict) return col.verdict(row)?.word ?? "";
  if ("state" in col && col.state)
    return col.word ? col.word(row) : toText(resolveStateProps(col.state(row)).value);
  return "";
}

export function matchesTableQuery<Row extends RowData>(
  row: Row,
  query: string,
  columns: readonly Column<Row>[],
): boolean {
  const q = query.trim();
  if (!q) return true;
  let allTexts: string[] | undefined;
  for (const token of tokenizeQuery(q)) {
    const m = CLAUSE_RE.exec(token);
    if (m?.[1]?.trim()) {
      const needle = m[1].trim().toLowerCase();
      const op = m[2]!;
      const value = unquote(m[3]!.trim());
      const col = columns.find(
        (c) => c.key.toLowerCase() === needle || c.label.toLowerCase() === needle,
      );
      if (!col) return false;
      const text = colText(row, col);
      if (op === "=" || op === "!=") {
        const eq =
          value === ""
            ? text.trim() === ""
            : col.match
              ? col.match(row, value)
              : text.toLowerCase() === value.toLowerCase();
        if (op === "=" ? !eq : eq) return false;
      } else if (op === "~") {
        if (!text.toLowerCase().includes(value.toLowerCase())) return false;
      } else {
        const raw =
          col.condition?.kind === "number"
            ? col.condition.read(row)
            : typeof col.sort?.(row) === "number"
              ? col.sort!(row)
              : text.replaceAll(",", "").trim();
        const target = Number(value.replaceAll(",", ""));
        const actual = raw == null || raw === "" ? Number.NaN : Number(raw);
        if (!Number.isFinite(target) || !Number.isFinite(actual) || !NUM_OPS[op]?.(actual, target))
          return false;
      }
      continue;
    }
    allTexts ??= columns.map((c) => colText(row, c)).filter(Boolean);
    if (!matchesToken(token, allTexts)) return false;
  }
  return true;
}

export function useTransitionDraft(value: string, commit: (next: string) => void) {
  const [draft, setDraft] = useState(value);
  const last = useRef(value);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const [, startTransition] = useTransition();

  useEffect(() => {
    if (value !== last.current) {
      last.current = value;
      setDraft(value);
    }
  }, [value]);

  const set = useCallback((next: string) => {
    last.current = next;
    setDraft(next);
    startTransition(() => commitRef.current(next));
  }, []);
  const reset = useCallback((next = "") => {
    last.current = next;
    setDraft(next);
  }, []);
  return { draft, set, reset };
}

export const VIRTUAL_THRESHOLD = 60;

export function useCollectionVirtualizer(opts: {
  count: number;
  scrollElement: HTMLElement | null;
  enabled: boolean;
  scrollPaddingStart?: number;
  pinnedIndices?: readonly number[];
}) {
  const h = Math.max(16, useRowHeight() || 24);
  const vp = Math.max(h * 8, opts.scrollElement?.clientHeight || 480);
  const virtualizer = useVirtualizer({
    count: opts.enabled ? opts.count : 0,
    getScrollElement: () => opts.scrollElement,
    estimateSize: () => h,
    overscan: Math.max(1, Math.ceil((2 * vp) / h)),
    scrollPaddingStart: opts.scrollPaddingStart ?? 0,
    rangeExtractor: opts.pinnedIndices?.length
      ? (range: Range) => {
          const s = new Set(defaultRangeExtractor(range));
          for (const i of opts.pinnedIndices!) if (i >= 0 && i < opts.count) s.add(i);
          return [...s].sort((a, b) => a - b);
        }
      : undefined,
  });
  const items = opts.enabled ? virtualizer.getVirtualItems() : null;
  const top = items?.length ? items[0]!.start : 0;
  const bottom = items?.length ? Math.max(0, virtualizer.getTotalSize() - items.at(-1)!.end) : 0;
  const indices = items
    ? items.map((v) => v.index)
    : Array.from({ length: opts.count }, (_, i) => i);
  return { virtualizer, items, indices, top, bottom };
}
