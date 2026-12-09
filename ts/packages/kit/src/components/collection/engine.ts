/**
 * Unified headless core for ListView, PlainList, and Table on TanStack Table v9 + Virtual.
 * Owns shared sorting (Intl.Collator), numeric-aware search & query clauses, virtualizer config,
 * Reading/Value provenance adaptation, and blocking damage inspection.
 */
import type { ListSearch, Reading } from "@pe/agent-contracts";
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
import type { ReactNode } from "react";
import type { Tone } from "../../lib/token";
import { handleCellProps, type HandleCellProps } from "../lang/cell-handle";
import type { StateCellProps } from "../lang/cell-state";
import { useRowHeight } from "../lang/scroll";

/* ── Shared TanStack Table v9 feature bundle ─────────────────────────────────────────── */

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

/* ── Natural collation & value comparison ────────────────────────────────────────────── */

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return "";
}

export function compareValues(a: unknown, b: unknown): number {
  const aNil = a == null || a === "";
  const bNil = b == null || b === "";
  if (aNil && bNil) return 0;
  if (aNil) return 1;
  if (bNil) return -1;
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) && Number.isNaN(b)) return 0;
    if (Number.isNaN(a)) return 1;
    if (Number.isNaN(b)) return -1;
    return a - b;
  }
  return COLLATOR.compare(toText(a), toText(b));
}

/* ── Reading & provenance types ──────────────────────────────────────────────────────── */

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

/** Adapts `@pe/agent-contracts` Reading<T> into useList inputs while retaining previous rows. */
export function listOf<T, Item>(
  reading: Reading<T>,
  rows: (value: T) => readonly Item[],
): {
  items: readonly Item[];
  rows: readonly Item[];
  status: ListReading;
  failure: string | undefined;
} {
  let source: T | undefined;
  let status: ListReading = "ready";
  let failure: string | undefined;
  switch (reading.state) {
    case "ready":
      source = reading.observation;
      status = "ready";
      break;
    case "loading":
      source = reading.previous;
      status = "pending";
      break;
    case "stale":
      source = reading.previous;
      status = "pending";
      break;
    case "failed":
      source = reading.previous;
      status = "failed";
      failure = reading.message;
      break;
    case "absent":
      source = undefined;
      status = "ready";
      break;
  }
  const items = source === undefined ? [] : rows(source);
  return { items, rows: items, status, failure };
}

/* ── Table column & state contracts (re-exported by @pe/kit/table/model) ─────────────── */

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

/** Resolve a StateColumn value (StateCellProps or HandleCellProps) to StateCellProps. */
export function resolveStateProps(raw: StateCellProps | HandleCellProps): StateCellProps {
  return "cell" in raw && raw.cell != null ? handleCellProps(raw) : raw;
}

/** Single source of truth for blocking row damage across Table, ListView, and 3D scene layers. */
export function rowDamage<Row>(row: Row, columns?: readonly Column<Row>[]): string | null {
  if (row && typeof row === "object") {
    const direct = (row as { damage?: unknown }).damage;
    if (typeof direct === "string" && direct.trim() !== "") return direct;
  }
  if (!columns?.length) return null;
  for (const col of columns) {
    if ("state" in col && col.state) {
      const resolved = resolveStateProps(col.state(row));
      if (typeof resolved.damage === "string" && resolved.damage.trim() !== "") {
        return resolved.damage;
      }
    } else if ("verdict" in col && col.verdict) {
      const v = col.verdict(row);
      if (v && v.tone === "alarm") return v.note || v.word || "alarm";
    }
  }
  return null;
}

/* ── Numeric-aware word & structured query clause matching ───────────────────────────── */

const NUMERIC_TOKEN = /^\d+(?:\.\d+)?$/;
const NUM_IN_TEXT = /(?<![A-Za-z0-9._-])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?![A-Za-z0-9._-])/g;

/** Tokenize query string respecting double-quoted phrases and optional `!` negation prefix. */
export function tokenizeQuery(input: string): string[] {
  const tokens: string[] = [];
  const re = /(!?"[^"]*"|\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    if (match[1]) tokens.push(match[1]);
  }
  return tokens;
}

function unquote(raw: string): string {
  return raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
}

/** Matches a standalone numeric token (e.g. "4" matches "4", "4.0", "Level 4", not "14"/"0.4"/"-4"/"A-104"). */
export function matchesNumericWord(haystack: string, target: string): boolean {
  const targetNum = Number(target);
  if (!Number.isFinite(targetNum)) return false;
  NUM_IN_TEXT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NUM_IN_TEXT.exec(haystack)) !== null) {
    const raw = (match[1] ?? "").replaceAll(",", "") + (match[2] ? `.${match[2]}` : "");
    if (Number(raw) === targetNum) return true;
  }
  return false;
}

/** Match a single keyword token (with optional `!` negation) against searchable text + optional IDs. */
function matchesToken(
  token: string,
  textParts: readonly string[],
  ids?: readonly number[],
): boolean {
  const negated = token.startsWith("!") && token.length > 1;
  const clean = unquote(negated ? token.slice(1) : token).trim();
  if (!clean) return true;
  const hit = NUMERIC_TOKEN.test(clean)
    ? Boolean(ids?.some((id) => id === Number(clean))) ||
      textParts.some((part) => matchesNumericWord(part, clean))
    : textParts.some((part) => part.toLowerCase().includes(clean.toLowerCase()));
  return negated ? !hit : hit;
}

export function matchesSearchable(
  searchable: ListSearchable,
  keywords: string,
  pills?: ListSearch["pills"],
  facetRead?: (field: string) => readonly string[],
): boolean {
  if (pills?.length && facetRead) {
    for (const pill of pills) {
      if (pill.op !== "=") return false;
      const values = facetRead(pill.field);
      const want = pill.value.toLowerCase();
      if (!values.some((v) => v.toLowerCase() === want)) return false;
    }
  }
  const trimmed = keywords.trim();
  if (!trimmed) return true;
  const textParts = searchable.text
    .filter((v): v is string | number => v != null && v !== "")
    .map(String);
  const tokens = tokenizeQuery(trimmed);
  return tokens.every((tok) => matchesToken(tok, textParts, searchable.ids));
}

type ClauseOp = "=" | "!=" | "~" | ">=" | "<=" | ">" | "<";

interface ParsedClause {
  field: string;
  op: ClauseOp;
  value: string;
}

const CLAUSE_RE = /^([^!=~<>"]+)(!=|>=|<=|=|~|>|<)(.*)$/;

function parseTableClause(token: string): ParsedClause | null {
  const m = CLAUSE_RE.exec(token);
  if (!m) return null;
  const field = m[1]!.trim();
  const op = m[2] as ClauseOp;
  const value = unquote(m[3]!.trim());
  if (!field) return null;
  return { field, op, value };
}

function columnTextValue<Row>(row: Row, col: Column<Row>): string {
  if (col.search) return col.search(row);
  if (col.facet) return col.facet(row);
  if (col.condition) {
    const v = col.condition.read(row);
    return v == null ? "" : String(v);
  }
  if (col.sort) return String(col.sort(row));
  if ("verdict" in col && col.verdict) return col.verdict(row)?.word ?? "";
  if ("state" in col && col.state) {
    if (col.word) return col.word(row);
    const resolved = resolveStateProps(col.state(row));
    return typeof resolved.value === "string" || typeof resolved.value === "number"
      ? String(resolved.value)
      : "";
  }
  return "";
}

function columnNumberValue<Row>(row: Row, col: Column<Row>): number | null {
  if (col.condition?.kind === "number") {
    const raw = col.condition.read(row);
    if (raw == null || raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  if (col.sort) {
    const v = col.sort(row);
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  const text = columnTextValue(row, col).replaceAll(",", "").trim();
  const n = Number(text);
  return text !== "" && Number.isFinite(n) ? n : null;
}

export function matchesTableQuery<Row extends RowData>(
  row: Row,
  query: string,
  columns: readonly Column<Row>[],
): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const tokens = tokenizeQuery(trimmed);
  for (const token of tokens) {
    const clause = parseTableClause(token);
    if (clause) {
      const needle = clause.field.toLowerCase();
      const col = columns.find(
        (c) => c.key.toLowerCase() === needle || c.label.toLowerCase() === needle,
      );
      if (!col) return false;
      const text = columnTextValue(row, col);
      const valLower = clause.value.toLowerCase();
      const textLower = text.toLowerCase();
      switch (clause.op) {
        case "=":
          if (clause.value === "") {
            if (text.trim() !== "") return false;
          } else if (col.match) {
            if (!col.match(row, clause.value)) return false;
          } else if (textLower !== valLower) {
            return false;
          }
          break;
        case "!=":
          if (clause.value === "") {
            if (text.trim() === "") return false;
          } else if (col.match) {
            if (col.match(row, clause.value)) return false;
          } else if (textLower === valLower) {
            return false;
          }
          break;
        case "~":
          if (!textLower.includes(valLower)) return false;
          break;
        case ">":
        case ">=":
        case "<":
        case "<=": {
          const target = Number(clause.value.replaceAll(",", ""));
          const actual = columnNumberValue(row, col);
          if (!Number.isFinite(target) || actual == null) return false;
          if (clause.op === ">" && !(actual > target)) return false;
          if (clause.op === ">=" && !(actual >= target)) return false;
          if (clause.op === "<" && !(actual < target)) return false;
          if (clause.op === "<=" && !(actual <= target)) return false;
          break;
        }
      }
      continue;
    }
    const texts = columns.map((c) => columnTextValue(row, c)).filter(Boolean);
    if (!matchesToken(token, texts)) return false;
  }
  return true;
}

/* ── Shared virtualizer helper ───────────────────────────────────────────────────────── */

export const VIRTUAL_THRESHOLD = 60;

function overscanForViewport(viewportHeight: number, rowHeight: number): number {
  const h = Math.max(16, rowHeight || 24);
  const vp = Math.max(h * 8, viewportHeight || 480);
  return Math.max(1, Math.ceil((2 * vp) / h));
}

export function useCollectionVirtualizer({
  count,
  scrollElement,
  enabled,
  scrollPaddingStart = 0,
  scrollMargin = 0,
  pinnedIndices,
}: {
  count: number;
  scrollElement: HTMLElement | null;
  enabled: boolean;
  scrollPaddingStart?: number;
  scrollMargin?: number;
  pinnedIndices?: readonly number[];
}) {
  const rowHeight = useRowHeight();
  const overscan = overscanForViewport(scrollElement?.clientHeight ?? 480, rowHeight);

  return useVirtualizer({
    count: enabled ? count : 0,
    getScrollElement: () => scrollElement,
    estimateSize: () => rowHeight || 24,
    overscan,
    scrollPaddingStart,
    scrollMargin,
    rangeExtractor: pinnedIndices?.length
      ? (range: Range) => {
          const base = defaultRangeExtractor(range);
          const merged = new Set(base);
          for (const idx of pinnedIndices) {
            if (idx >= 0 && idx < count) merged.add(idx);
          }
          return [...merged].sort((a, b) => a - b);
        }
      : undefined,
  });
}
