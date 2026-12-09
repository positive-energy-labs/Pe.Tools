/**
 * Unified ListView, PlainList, useList, useSearchKey, and listColumns built directly on
 * TanStack Table v9 + Virtual (`engine.ts`) and the unified `Row` primitive.
 */
import {
  emptyListSearch,
  listSearchRefusal,
  pickListPill,
  type ListSearch,
} from "@pe/agent-contracts";
import {
  useTable,
  type ColumnDef,
  type ExpandedState,
  type SortingState,
} from "@tanstack/react-table";
import { ArrowDownWideNarrow, ChevronRight, Filter, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { Tone } from "../../lib/token";
import { cn, focusQuiet } from "../../lib/utils";
import { useScopeKeys } from "../../keys";
import type { Ref } from "../lang/attention";
import { Button, ButtonKind } from "../lang/button";
import { NarrowChip } from "../lang/chip";
import { EmptyState } from "../lang/empty";
import { land } from "../lang/land";
import { OutcomeLine } from "../lang/outcome";
import { Popover, PopoverContent, PopoverTrigger } from "../lang/popover";
import { Scroll, useScroller } from "../lang/scroll";
import { valueRows, type ValueItems } from "../lang/value";
import {
  COLLECTION_FEATURES,
  VIRTUAL_THRESHOLD,
  compareValues,
  matchesSearchable,
  useCollectionVirtualizer,
  type ListFacet,
  type ListReading,
  type ListSearchable,
} from "./engine";
import { Row, type RowDivProps, type RowState } from "./row";
import "./collection.css";

/* ── Public List Types ───────────────────────────────────────────────────────────────── */

export interface ListState<Sort extends string = string> {
  search: ListSearch;
  sort: Sort | "";
  closed: readonly string[];
  open: readonly string[];
  selected: readonly string[];
}

export function emptyListState<Sort extends string = string>(): ListState<Sort> {
  return { search: emptyListSearch(), sort: "", closed: [], open: [], selected: [] };
}

export interface ListPersist<Sort extends string = string> {
  scope?: string;
  search: ListSearch;
  sort: Sort | "";
  onChange: (search: ListSearch, sort: Sort | "") => void;
}

export interface ListItem<T> {
  key: string;
  item: T;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  section: string;
  refusal: string | null;
  stage: RowState["stage"];
  subject?: Ref;
}

export interface ListSection<T> {
  label: string;
  items: readonly ListItem<T>[];
  total: number;
  edits: number;
  collapsible: boolean;
  closed: boolean;
}

export type ListOptions<T, Sort extends string = string, Data = readonly T[]> = ValueItems<
  T,
  Data
> & {
  status?: ListReading;
  failure?: string;
  keyOf: (item: T) => string;
  search: (item: T) => ListSearchable;
  facets?: readonly ListFacet<T>[];
  subjectOf?: (item: T) => Ref | undefined;
  stageOf?: (item: T) => RowState["stage"];
  refusalOf?: (item: T) => string | null | undefined;
  groups?: {
    of: (item: T) => string;
    order?: readonly string[];
    collapsible?: readonly string[];
    defaultClosed?: readonly string[];
  };
  tree?: { childrenOf: (item: T) => readonly T[] };
  sorts?: Readonly<Record<Sort, (item: T) => string | number | undefined>>;
  select?: "none" | "single" | "multi";
  onPick?: (item: T, context: { reading: ListReading }) => void;
  state?: ListState<Sort>;
  initialState?: Partial<ListState<Sort>>;
  onState?: (state: ListState<Sort>, context: { reading: ListReading }) => void;
  persist?: ListPersist<Sort>;
  scope?: string;
  followSelection?: {
    key:
      | string
      | null
      | ((rows: readonly ListItem<T>[], selected: readonly string[]) => string | null);
    context?: string;
    open?: readonly string[];
  };
};

export type ListRowParts = Omit<
  RowDivProps,
  | "as"
  | "id"
  | "role"
  | "cursor"
  | "selected"
  | "onClick"
  | "depth"
  | "expanded"
  | "onToggle"
  | "subject"
> & { subject?: never };

export interface ListController<T, Sort extends string = string> {
  state: ListState<Sort>;
  draftKeywords: string;
  reading: ListReading;
  failure: string | undefined;
  total: number;
  shown: number;
  sections: readonly ListSection<T>[];
  flat: readonly ListItem<T>[];
  cursor: string | null;
  tree: boolean;
  select: "none" | "single" | "multi";
  sortKeys: readonly Sort[];
  facets: readonly ListFacet<T>[];
  searchRefusal: string | null;
  allFacetOptions: ReadonlyMap<string, readonly string[]>;
  setKeywords: (keywords: string) => void;
  flushSearch: () => void;
  pickPill: (field: string, value: string) => void;
  removePill: (index: number) => void;
  clearSearch: () => void;
  cycleSort: () => void;
  setSort: (sort: Sort | "") => void;
  toggleSection: (label: string) => void;
  toggleOpen: (key: string) => void;
  setCursor: (key: string | null) => void;
  pick: (item: ListItem<T>) => void;
  toggleSelect: (key: string, range?: boolean) => void;
  clearSelection: () => void;
  reveal: (key: string) => void;
  bindReveal: (fn: ((key: string) => void) | null) => void;
}

/* ── Global `/` Search Key Registry ──────────────────────────────────────────────────── */

export interface SearchKeyOwner {
  region: () => HTMLElement | null;
  focus: () => void;
}

const searchOwners: SearchKeyOwner[] = [];
let searchKeyInstalled = false;

function isTextInput(el: Element | null): boolean {
  if (!el) return false;
  return el.matches('input, textarea, select, [contenteditable="true"], [role="textbox"]');
}

function onGlobalSlash(event: globalThis.KeyboardEvent) {
  if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
  if (isTextInput(document.activeElement)) return;
  const live = searchOwners
    .map((owner) => ({ owner, el: owner.region() }))
    .filter((entry): entry is { owner: SearchKeyOwner; el: HTMLElement } =>
      Boolean(entry.el && entry.el.isConnected),
    );
  if (!live.length) return;
  const active = document.activeElement;
  const chosen =
    live.find((e) => active && e.el.contains(active)) ??
    live.find((e) => e.el.matches(":hover")) ??
    live[0]!;
  event.preventDefault();
  chosen.owner.focus();
}

export function useSearchKey(owner: SearchKeyOwner): void {
  const ref = useRef(owner);
  ref.current = owner;
  useEffect(() => {
    const entry: SearchKeyOwner = {
      region: () => ref.current.region(),
      focus: () => ref.current.focus(),
    };
    searchOwners.push(entry);
    if (!searchKeyInstalled && typeof Element !== "undefined") {
      document.body.addEventListener("keydown", onGlobalSlash);
      searchKeyInstalled = true;
    }
    return () => {
      const idx = searchOwners.indexOf(entry);
      if (idx >= 0) searchOwners.splice(idx, 1);
      if (searchOwners.length === 0 && searchKeyInstalled && typeof Element !== "undefined") {
        document.body.removeEventListener("keydown", onGlobalSlash);
        searchKeyInstalled = false;
      }
    };
  }, []);
}

/* ── Responsive trailing meta column priorities ──────────────────────────────────────── */

export function listColumns<K extends string>(
  columns: Record<K, { kind: "number" | "bar" | "mark"; priority: 0 | 1 | 2 }>,
): Record<K, { "data-list-column": string; "data-priority": number }> {
  const out = {} as Record<K, { "data-list-column": string; "data-priority": number }>;
  for (const key of Object.keys(columns) as K[]) {
    out[key] = { "data-list-column": columns[key].kind, "data-priority": columns[key].priority };
  }
  return out;
}

/* ── Headless useList Hook (TanStack Table v9) ───────────────────────────────────────── */

function readFacetValues<T>(facet: ListFacet<T>, item: T): string[] {
  const raw = facet.values(item);
  if (raw == null) return [];
  return Array.isArray(raw) ? raw.filter(Boolean).map(String) : [String(raw)];
}

function flattenAll<T>(
  items: readonly T[],
  childrenOf?: (item: T) => readonly T[],
  parentMap?: Map<string, string>,
  keyOf?: (item: T) => string,
): T[] {
  if (!childrenOf) return [...items];
  const out: T[] = [];
  const visit = (nodes: readonly T[], parentKey?: string) => {
    for (const node of nodes) {
      out.push(node);
      const k = keyOf?.(node);
      if (k && parentKey && parentMap) parentMap.set(k, parentKey);
      const kids = childrenOf(node);
      if (kids?.length) visit(kids, k);
    }
  };
  visit(items);
  return out;
}

export function useList<T, Sort extends string = string, Data = readonly T[]>(
  input: ListOptions<T, Sort, Data>,
): ListController<T, Sort> {
  const derived =
    input.value !== undefined && input.rowsOf !== undefined
      ? valueRows(input.value, input.rowsOf)
      : { items: input.items ?? [], status: "ready" as ListReading, failure: undefined };

  const items = derived.items;
  const reading: ListReading = input.status ?? derived.status;
  const failure = input.failure ?? derived.failure;
  const select = input.select ?? "single";
  const facets = input.facets ?? [];
  const sortKeys = useMemo(
    () => (input.sorts ? (Object.keys(input.sorts) as Sort[]) : []),
    [input.sorts],
  );

  const [internal, setInternal] = useState<ListState<Sort>>(() => ({
    ...emptyListState<Sort>(),
    closed: input.groups?.defaultClosed ?? [],
    ...input.initialState,
    ...(input.persist ? { search: input.persist.search, sort: input.persist.sort } : {}),
  }));

  const state: ListState<Sort> = useMemo(() => {
    const base = input.state ?? internal;
    return input.persist
      ? { ...base, search: input.persist.search, sort: input.persist.sort }
      : base;
  }, [input.state, internal, input.persist]);

  const [draftKeywords, setDraftKeywords] = useState(state.search.keywords);
  const lastPublished = useRef(state.search.keywords);
  const persistTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [, startTransition] = useTransition();

  // Sync external search changes unless they are simply echoing our own published value
  useEffect(() => {
    if (state.search.keywords !== lastPublished.current) {
      lastPublished.current = state.search.keywords;
      setDraftKeywords(state.search.keywords);
    }
  }, [state.search.keywords]);

  const stateRef = useRef(state);
  stateRef.current = state;
  const readingRef = useRef(reading);
  readingRef.current = reading;

  const commitState = useCallback(
    (updater: (prev: ListState<Sort>) => ListState<Sort>, immediatePersist = false) => {
      const next = updater(stateRef.current);
      if (input.state === undefined) setInternal(next);
      input.onState?.(next, { reading: readingRef.current });
      if (
        input.persist &&
        (next.search !== stateRef.current.search || next.sort !== stateRef.current.sort)
      ) {
        lastPublished.current = next.search.keywords;
        if (persistTimer.current) clearTimeout(persistTimer.current);
        if (immediatePersist) {
          input.persist.onChange(next.search, next.sort);
        } else {
          persistTimer.current = setTimeout(() => {
            persistTimer.current = null;
            input.persist?.onChange(next.search, next.sort);
          }, 250);
        }
      }
    },
    [input.state, input.onState, input.persist],
  );

  useEffect(
    () => () => {
      if (persistTimer.current) clearTimeout(persistTimer.current);
    },
    [],
  );

  const setKeywords = useCallback(
    (keywords: string) => {
      setDraftKeywords(keywords);
      startTransition(() => {
        commitState((prev) => ({ ...prev, search: { ...prev.search, keywords } }), false);
      });
    },
    [commitState],
  );

  const flushSearch = useCallback(() => {
    if (persistTimer.current) {
      clearTimeout(persistTimer.current);
      persistTimer.current = null;
      input.persist?.onChange(stateRef.current.search, stateRef.current.sort);
    }
  }, [input.persist]);

  const pickPill = useCallback(
    (field: string, value: string) => {
      commitState((prev) => ({ ...prev, search: pickListPill(prev.search, field, value) }), true);
    },
    [commitState],
  );

  const removePill = useCallback(
    (index: number) => {
      commitState(
        (prev) => ({
          ...prev,
          search: { ...prev.search, pills: prev.search.pills.filter((_, i) => i !== index) },
        }),
        true,
      );
    },
    [commitState],
  );

  const clearSearch = useCallback(() => {
    setDraftKeywords("");
    lastPublished.current = "";
    commitState((prev) => ({ ...prev, search: emptyListSearch() }), true);
  }, [commitState]);

  const setSort = useCallback(
    (sort: Sort | "") => {
      commitState((prev) => ({ ...prev, sort }), true);
    },
    [commitState],
  );

  const cycleSort = useCallback(() => {
    if (!sortKeys.length) return;
    commitState((prev) => {
      const idx = prev.sort ? sortKeys.indexOf(prev.sort) : -1;
      const next = idx + 1 < sortKeys.length ? sortKeys[idx + 1]! : "";
      return { ...prev, sort: next };
    }, true);
  }, [sortKeys, commitState]);

  const toggleSection = useCallback(
    (label: string) => {
      commitState((prev) => ({
        ...prev,
        closed: prev.closed.includes(label)
          ? prev.closed.filter((x) => x !== label)
          : [...prev.closed, label],
      }));
    },
    [commitState],
  );

  const toggleOpen = useCallback(
    (key: string) => {
      commitState((prev) => ({
        ...prev,
        open: prev.open.includes(key) ? prev.open.filter((x) => x !== key) : [...prev.open, key],
      }));
    },
    [commitState],
  );

  const searchRefusal = useMemo(
    () =>
      facets.length
        ? listSearchRefusal(
            state.search,
            facets.map((f) => f.key),
          )
        : null,
    [state.search, facets],
  );

  const filtering = state.search.keywords.trim() !== "" || state.search.pills.length > 0;

  // Compute parent map & total count + facet autocomplete catalog
  const { parentMap, total, allFacetOptions } = useMemo(() => {
    const parents = new Map<string, string>();
    const all = flattenAll(items, input.tree?.childrenOf, parents, input.keyOf);
    const facetOpts = new Map<string, string[]>();
    for (const f of facets) {
      const seen = new Set<string>();
      for (const item of all) {
        for (const v of readFacetValues(f, item)) seen.add(v);
      }
      facetOpts.set(
        f.key,
        [...seen].sort((a, b) => compareValues(a, b)),
      );
    }
    return { parentMap: parents, total: all.length, allFacetOptions: facetOpts };
  }, [items, input.tree?.childrenOf, input.keyOf, facets]);

  // Unified TanStack Table v9 instance for filtering, sorting, and tree expansion
  const sortAccessor = state.sort && input.sorts ? input.sorts[state.sort] : undefined;
  const columns = useMemo<ColumnDef<typeof COLLECTION_FEATURES, T, unknown>[]>(
    () => [
      {
        id: "item",
        accessorFn: (row) => (sortAccessor ? sortAccessor(row) : input.keyOf(row)),
        sortFn: (rowA, rowB) => compareValues(rowA.getValue("item"), rowB.getValue("item")),
      },
    ],
    [sortAccessor, input.keyOf],
  );

  const sortingState = useMemo<SortingState>(
    () => (state.sort ? [{ id: "item", desc: false }] : []),
    [state.sort],
  );

  const expandedState = useMemo<ExpandedState>(() => {
    if (!input.tree) return {};
    if (filtering) return true;
    const map: Record<string, boolean> = {};
    for (const k of state.open) map[k] = true;
    return map;
  }, [input.tree, filtering, state.open]);

  const table = useTable({
    features: COLLECTION_FEATURES,
    data: items as T[],
    columns,
    getRowId: (row) => input.keyOf(row),
    getSubRows: input.tree ? (row) => input.tree!.childrenOf(row) as T[] : undefined,
    filterFromLeafRows: Boolean(input.tree),
    globalFilterFn: (row) => {
      if (searchRefusal) return false;
      const item = row.original;
      return matchesSearchable(
        input.search(item),
        state.search.keywords,
        state.search.pills,
        (field) => {
          const facet = facets.find((f) => f.key === field);
          return facet ? readFacetValues(facet, item) : [];
        },
      );
    },
    state: {
      globalFilter: filtering ? state.search : undefined,
      sorting: sortingState,
      expanded: expandedState,
    },
  });

  const modelRows = table.getRowModel().rows;

  // Assemble sections and flattened ListItem[]
  const { sections, flat } = useMemo(() => {
    const collapsibleSet = new Set(input.groups?.collapsible ?? []);
    const closedSet = new Set(state.closed);
    const toListItem = (row: (typeof modelRows)[number], section: string): ListItem<T> => {
      const item = row.original;
      const key = input.keyOf(item);
      const hasChildren = Boolean(input.tree && input.tree.childrenOf(item).length > 0);
      return {
        key,
        item,
        depth: row.depth,
        hasChildren,
        expanded: filtering || state.open.includes(key),
        section,
        refusal: input.refusalOf?.(item) ?? null,
        stage: input.stageOf?.(item) ?? "clean",
        subject: input.subjectOf?.(item),
      };
    };

    if (!input.groups) {
      const list = modelRows.map((r) => toListItem(r, ""));
      const edits = list.filter((x) => x.stage && x.stage !== "clean").length;
      return {
        sections: list.length
          ? [
              {
                label: "",
                items: list,
                total: list.length,
                edits,
                collapsible: false,
                closed: false,
              },
            ]
          : [],
        flat: list,
      };
    }

    const byGroup = new Map<string, ListItem<T>[]>();
    for (const r of modelRows) {
      const g = input.groups.of(r.original);
      const arr = byGroup.get(g) ?? [];
      arr.push(toListItem(r, g));
      byGroup.set(g, arr);
    }

    const orderedLabels: string[] = [];
    for (const label of input.groups.order ?? []) {
      if (byGroup.has(label)) orderedLabels.push(label);
    }
    for (const label of byGroup.keys()) {
      if (!orderedLabels.includes(label)) orderedLabels.push(label);
    }

    const builtSections: ListSection<T>[] = [];
    const builtFlat: ListItem<T>[] = [];
    for (const label of orderedLabels) {
      const groupItems = byGroup.get(label)!;
      const collapsible = collapsibleSet.has(label);
      const closed = collapsible && !filtering && closedSet.has(label);
      const edits = groupItems.filter((x) => x.stage && x.stage !== "clean").length;
      builtSections.push({
        label,
        items: closed ? [] : groupItems,
        total: groupItems.length,
        edits,
        collapsible,
        closed,
      });
      if (!closed) builtFlat.push(...groupItems);
    }
    return { sections: builtSections, flat: builtFlat };
  }, [
    modelRows,
    input.groups,
    input.keyOf,
    input.tree,
    input.refusalOf,
    input.stageOf,
    input.subjectOf,
    state.closed,
    state.open,
    filtering,
  ]);

  const [cursor, setCursor] = useState<string | null>(null);
  const lastSelectedAnchor = useRef<string | null>(null);
  const revealImpl = useRef<((key: string) => void) | null>(null);

  const bindReveal = useCallback((fn: ((key: string) => void) | null) => {
    revealImpl.current = fn;
  }, []);

  const reveal = useCallback(
    (key: string) => {
      const ancestors: string[] = [];
      let cur = parentMap.get(key);
      while (cur) {
        ancestors.push(cur);
        cur = parentMap.get(cur);
      }
      const inCurrent = flat.some((x) => x.key === key);
      commitState((prev) => {
        const nextOpen = ancestors.length ? [...new Set([...prev.open, ...ancestors])] : prev.open;
        const nextSearch = !inCurrent && filtering ? emptyListSearch() : prev.search;
        if (!inCurrent && filtering) {
          setDraftKeywords("");
          lastPublished.current = "";
        }
        return {
          ...prev,
          search: nextSearch,
          open: nextOpen,
          closed: inCurrent ? prev.closed : [],
        };
      });
      setCursor(key);
      queueMicrotask(() => revealImpl.current?.(key));
    },
    [parentMap, flat, filtering, commitState],
  );

  // Follow external selection changes
  const prevFollow = useRef<{ key: string | null; context?: string }>({ key: null });
  useEffect(() => {
    const fs = input.followSelection;
    if (!fs) return;
    const resolvedKey = typeof fs.key === "function" ? fs.key(flat, state.selected) : fs.key;
    const changed =
      resolvedKey !== prevFollow.current.key || fs.context !== prevFollow.current.context;
    if (!changed) return;
    prevFollow.current = { key: resolvedKey, context: fs.context };
    if (fs.open?.length) {
      commitState((prev) => ({ ...prev, open: [...new Set([...prev.open, ...fs.open!])] }));
    }
    if (resolvedKey) {
      if (select !== "none" && !state.selected.includes(resolvedKey)) {
        commitState((prev) => ({ ...prev, selected: [resolvedKey] }));
      }
      reveal(resolvedKey);
    }
  }, [input.followSelection, flat, state.selected, select, commitState, reveal]);

  const pick = useCallback(
    (item: ListItem<T>) => {
      if (item.refusal != null) return;
      setCursor(item.key);
      if (select === "single") {
        commitState((prev) => ({ ...prev, selected: [item.key] }));
      } else if (select === "multi") {
        lastSelectedAnchor.current = item.key;
        commitState((prev) => ({ ...prev, selected: [item.key] }));
      }
      input.onPick?.(item.item, { reading: readingRef.current });
    },
    [select, commitState, input.onPick],
  );

  const toggleSelect = useCallback(
    (key: string, range = false) => {
      if (select === "none") return;
      if (select === "single") {
        commitState((prev) => ({ ...prev, selected: [key] }));
        return;
      }
      commitState((prev) => {
        if (range && lastSelectedAnchor.current) {
          const keys = flat.map((r) => r.key);
          const a = keys.indexOf(lastSelectedAnchor.current);
          const b = keys.indexOf(key);
          if (a >= 0 && b >= 0) {
            const [lo, hi] = a < b ? [a, b] : [b, a];
            return {
              ...prev,
              selected: [...new Set([...prev.selected, ...keys.slice(lo, hi + 1)])],
            };
          }
        }
        lastSelectedAnchor.current = key;
        const has = prev.selected.includes(key);
        return {
          ...prev,
          selected: has ? prev.selected.filter((k) => k !== key) : [...prev.selected, key],
        };
      });
    },
    [select, flat, commitState],
  );

  const clearSelection = useCallback(() => {
    commitState((prev) => (prev.selected.length ? { ...prev, selected: [] } : prev));
  }, [commitState]);

  return {
    state,
    draftKeywords,
    reading,
    failure,
    total,
    shown: flat.length,
    sections,
    flat,
    cursor,
    tree: Boolean(input.tree),
    select,
    sortKeys,
    facets,
    searchRefusal,
    allFacetOptions,
    setKeywords,
    flushSearch,
    pickPill,
    removePill,
    clearSearch,
    cycleSort,
    setSort,
    toggleSection,
    toggleOpen,
    setCursor,
    pick,
    toggleSelect,
    clearSelection,
    reveal,
    bindReveal,
  };
}

/* ── ListView & PlainList Components ─────────────────────────────────────────────────── */

export interface ListViewProps<T, Sort extends string = string> {
  list: ListController<T, Sort>;
  row: (item: T) => ListRowParts;
  "aria-label": string;
  empty: { message: string; exit: string };
  maxHeight?: string;
  columns?: { label: ReactNode; meta?: ReactNode };
  search?: "always";
  header?: ReactNode;
  detail?: (item: T) => ReactNode;
  sectionProps?: (
    section: ListSection<T>,
  ) => Pick<
    HTMLAttributes<HTMLElement>,
    "onDragOver" | "onDrop" | "onDragEnter" | "onDragLeave" | "onContextMenu"
  > & { "data-dim"?: boolean; "data-tone"?: Tone };
}

function isInteractiveDescendant(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input, textarea, select, button, a[href], [contenteditable="true"], [role="textbox"], [role="combobox"], [data-list-search]',
    ),
  );
}

function ListBody<T, Sort extends string>({
  list,
  row: renderParts,
  "aria-label": label,
  empty,
  columns,
  search: searchMode,
  header,
  detail,
  sectionProps,
  plain,
}: ListViewProps<T, Sort> & { plain: boolean }) {
  const rootId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const [barHeight, setBarHeight] = useState(0);
  const [filterOpen, setFilterOpen] = useState(false);
  const scroller = useScroller();

  const filtering = list.draftKeywords.trim() !== "" || list.state.search.pills.length > 0;
  const showBar =
    !plain && (searchMode === "always" || list.total > 7 || filtering || Boolean(list.state.sort));

  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el || !showBar) {
      setBarHeight(0);
      return;
    }
    const update = () => setBarHeight(Math.ceil(el.getBoundingClientRect().height));
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [showBar]);

  useSearchKey({
    region: () => (showBar ? rootRef.current : null),
    focus: () => {
      inputRef.current?.focus();
      inputRef.current?.select();
    },
  });

  const pickable = useMemo(() => list.flat.filter((entry) => entry.refusal == null), [list.flat]);

  // Virtualization activates for single/flat large lists >= 60 rows when not plain
  const virtualize = !plain && list.shown >= VIRTUAL_THRESHOLD && list.sections.length <= 1;
  const virtualizer = useCollectionVirtualizer({
    count: list.flat.length,
    scrollElement: scroller,
    enabled: virtualize,
    scrollPaddingStart: barHeight,
  });

  // Bind reveal(key) to DOM scroll + land()
  useEffect(() => {
    list.bindReveal((key) => {
      const idx = list.flat.findIndex((r) => r.key === key);
      if (virtualize && idx >= 0) {
        virtualizer.scrollToIndex(idx, { align: "auto" });
      }
      requestAnimationFrame(() => {
        const el = rootRef.current?.querySelector<HTMLElement>(
          `[data-slot="row"][data-key="${CSS.escape(key)}"]`,
        );
        if (el) land(el);
      });
    });
    return () => list.bindReveal(null);
  }, [list, virtualize, virtualizer]);

  const moveCursor = useCallback(
    (delta: number, extend = false) => {
      if (!pickable.length) return;
      const curIdx = list.cursor ? pickable.findIndex((r) => r.key === list.cursor) : -1;
      const nextIdx =
        curIdx < 0
          ? delta > 0
            ? 0
            : pickable.length - 1
          : Math.max(0, Math.min(pickable.length - 1, curIdx + delta));
      const target = pickable[nextIdx];
      if (!target) return;
      list.setCursor(target.key);
      if (extend && list.select === "multi") list.toggleSelect(target.key, true);
      if (virtualize) {
        const flatIdx = list.flat.findIndex((r) => r.key === target.key);
        if (flatIdx >= 0) virtualizer.scrollToIndex(flatIdx, { align: "auto" });
      } else {
        rootRef.current
          ?.querySelector<HTMLElement>(`[data-slot="row"][data-key="${CSS.escape(target.key)}"]`)
          ?.scrollIntoView?.({ block: "nearest" });
      }
    },
    [pickable, list, virtualize, virtualizer],
  );

  const listKey = (
    hotkey: Parameters<typeof useScopeKeys>[0][number]["hotkey"],
    keyLabel: string,
    run: () => boolean | void,
    available?: () => boolean,
  ) => ({
    hotkey,
    label: keyLabel,
    available,
    callback: (e: globalThis.KeyboardEvent) => {
      if (isInteractiveDescendant(e.target)) return;
      if (run() !== false) e.preventDefault();
    },
    options: { preventDefault: false },
  });

  useScopeKeys(
    [
      listKey("ArrowDown", "Next row", () => moveCursor(1)),
      listKey("ArrowUp", "Previous row", () => moveCursor(-1)),
      listKey(
        "Shift+ArrowDown",
        "Extend selection down",
        () => moveCursor(1, true),
        () => list.select === "multi",
      ),
      listKey(
        "Shift+ArrowUp",
        "Extend selection up",
        () => moveCursor(-1, true),
        () => list.select === "multi",
      ),
      listKey("Home", "First row", () => {
        if (pickable[0]) list.setCursor(pickable[0].key);
      }),
      listKey("End", "Last row", () => {
        const last = pickable.at(-1);
        if (last) list.setCursor(last.key);
      }),
      listKey("Enter", "Open row", () => {
        const active = list.flat.find((r) => r.key === list.cursor);
        if (!active) return false;
        list.pick(active);
      }),
      listKey(
        "Space",
        "Toggle selection",
        () => {
          if (!list.cursor) return false;
          list.toggleSelect(list.cursor);
        },
        () => list.select === "multi",
      ),
      listKey(
        "ArrowRight",
        "Expand branch",
        () => {
          const idx = list.flat.findIndex((r) => r.key === list.cursor);
          const cur = idx >= 0 ? list.flat[idx] : null;
          if (!cur || !cur.hasChildren) return false;
          if (!cur.expanded) list.toggleOpen(cur.key);
          else if (list.flat[idx + 1] && list.flat[idx + 1]!.depth > cur.depth) {
            list.setCursor(list.flat[idx + 1]!.key);
          }
        },
        () => list.tree,
      ),
      listKey(
        "ArrowLeft",
        "Collapse branch",
        () => {
          const idx = list.flat.findIndex((r) => r.key === list.cursor);
          const cur = idx >= 0 ? list.flat[idx] : null;
          if (!cur) return false;
          if (cur.hasChildren && cur.expanded) list.toggleOpen(cur.key);
          else if (cur.depth > 0) {
            for (let i = idx - 1; i >= 0; i--) {
              if (list.flat[i]!.depth < cur.depth) {
                list.setCursor(list.flat[i]!.key);
                return;
              }
            }
          } else if (cur.section) list.toggleSection(cur.section);
        },
        () => list.tree,
      ),
      listKey("Escape", "Clear search or selection", () => {
        if (filtering) list.clearSearch();
        else if (list.state.selected.length) list.clearSelection();
        else return false;
      }),
    ],
    rootRef,
  );

  const rowDomId = (key: string) => `${rootId}-row-${key}`;
  const activeDescendant = list.cursor ? rowDomId(list.cursor) : undefined;

  const renderEntry = (entry: ListItem<T>, index: number) => {
    const parts = renderParts(entry.item);
    const isSelected = list.state.selected.includes(entry.key);
    const isCursor = list.cursor === entry.key;
    const isDetailOpen = Boolean(detail && list.state.open.includes(entry.key));
    const detailNode = isDetailOpen && detail ? detail(entry.item) : null;

    const detailToggle = detail ? (
      <Button
        icon={
          <ChevronRight
            aria-hidden="true"
            className={cn("size-3 transition-transform", isDetailOpen && "rotate-90")}
          />
        }
        label={isDetailOpen ? "Close details" : "Open details"}
        onClick={(e) => {
          e.stopPropagation();
          list.toggleOpen(entry.key);
        }}
      />
    ) : null;

    const mergedActions =
      parts.actions || detailToggle ? (
        <>
          {parts.actions}
          {detailToggle}
        </>
      ) : undefined;

    return (
      <Row
        key={entry.key}
        {...parts}
        id={rowDomId(entry.key)}
        role={list.tree ? "treeitem" : "option"}
        aria-level={list.tree ? entry.depth + 1 : undefined}
        aria-expanded={list.tree && entry.hasChildren ? entry.expanded : undefined}
        data-key={entry.key}
        data-index={index}
        depth={entry.depth}
        expanded={entry.hasChildren ? entry.expanded : undefined}
        onToggle={entry.hasChildren ? () => list.toggleOpen(entry.key) : undefined}
        cursor={isCursor}
        selected={isSelected}
        stage={parts.stage ?? entry.stage}
        refusal={parts.refusal ?? entry.refusal}
        subject={entry.subject}
        actions={mergedActions}
        onClick={(event) => {
          if (list.select === "multi" && (event.metaKey || event.ctrlKey || event.shiftKey)) {
            list.toggleSelect(entry.key, event.shiftKey);
          } else {
            list.pick(entry);
          }
        }}
        band={
          detailNode ? (
            <div data-list-detail="" className="min-w-0 hairline-b py-1">
              {detailNode}
            </div>
          ) : (
            parts.band
          )
        }
      />
    );
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Backspace" && list.draftKeywords === "" && list.state.search.pills.length) {
      event.preventDefault();
      list.removePill(list.state.search.pills.length - 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (filtering) list.clearSearch();
      else focusQuiet(rootRef.current);
    } else if (event.key === "ArrowDown" && pickable.length) {
      event.preventDefault();
      list.setCursor(pickable[0]!.key);
      focusQuiet(rootRef.current);
    }
  };

  return (
    <div
      ref={rootRef}
      data-list-view=""
      data-reading={list.reading}
      role={list.tree ? "tree" : "listbox"}
      aria-label={label}
      aria-busy={list.reading === "pending" || undefined}
      aria-activedescendant={activeDescendant}
      aria-multiselectable={list.select === "multi" || undefined}
      tabIndex={0}
      style={{ ["--pe-list-bar-h" as string]: `${barHeight}px` }}
    >
      {showBar ? (
        <div ref={barRef} data-list-bar-wrap="">
          <div
            data-list-bar=""
            data-surface="artifact"
            className="flex flex-wrap items-center gap-1 px-(--item-pad-x) py-1"
          >
            <ButtonKind value="quiet">
              <div
                data-list-search=""
                data-control-frame=""
                className="flex min-h-(--control-h) min-w-0 flex-1 flex-wrap items-center gap-1 rounded-control border border-line bg-line/20 px-(--control-pad-x)"
              >
                <Search aria-hidden="true" className="size-3 shrink-0 text-ink-mute" />
                {list.state.search.pills.map((pill, i) => (
                  <NarrowChip
                    key={`${pill.field}:${pill.value}:${i}`}
                    label={`${pill.field}: ${pill.value}`}
                    title={`Filter ${pill.field} = ${pill.value}`}
                    onRemove={() => list.removePill(i)}
                  />
                ))}
                <input
                  ref={inputRef}
                  type="search"
                  value={list.draftKeywords}
                  aria-label={`Search ${label}`}
                  placeholder={`Search ${label.toLowerCase()}…`}
                  onChange={(e) => list.setKeywords(e.target.value)}
                  onBlur={() => list.flushSearch()}
                  onKeyDown={handleSearchKeyDown}
                  className="min-w-16 flex-1 bg-transparent t-small text-ink placeholder:text-ink-2 outline-none"
                />
                {filtering ? (
                  <Button
                    icon={X}
                    label="Clear search"
                    onClick={() => {
                      list.clearSearch();
                      inputRef.current?.focus();
                    }}
                  />
                ) : null}
              </div>

              {list.facets.length > 0 ? (
                <Popover open={filterOpen} onOpenChange={setFilterOpen}>
                  <PopoverTrigger
                    render={
                      <Button
                        icon={Filter}
                        label="Filter"
                        pressed={list.state.search.pills.length > 0}
                      />
                    }
                  />
                  <PopoverContent className="w-64 p-2">
                    <div className="flex flex-col gap-2">
                      {list.facets.map((facet) => {
                        const opts = list.allFacetOptions.get(facet.key) ?? [];
                        return (
                          <div key={facet.key} className="flex flex-col gap-1">
                            <span className="t-small t-upper">{facet.label}</span>
                            <div className="flex flex-wrap gap-1">
                              {opts.slice(0, 20).map((val) => (
                                <Button
                                  key={val}
                                  kind="framed"
                                  label={`${facet.label}: ${val}`}
                                  onClick={() => {
                                    list.pickPill(facet.key, val);
                                    setFilterOpen(false);
                                  }}
                                >
                                  {val}
                                </Button>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </PopoverContent>
                </Popover>
              ) : null}

              {list.sortKeys.length > 0 ? (
                <Button
                  icon={ArrowDownWideNarrow}
                  label={list.state.sort ? `Sorted by ${list.state.sort}` : "Sort"}
                  pressed={Boolean(list.state.sort)}
                  onClick={() => list.cycleSort()}
                />
              ) : null}

              {list.reading === "pending" && list.total > 0 ? (
                <OutcomeLine kind="busy" label="reading…" />
              ) : null}
            </ButtonKind>
          </div>
          {header}
        </div>
      ) : (
        (header ?? null)
      )}

      {columns ? (
        <div
          role="presentation"
          className="flex h-(--item-h) min-w-0 items-center justify-between gap-2 hairline-b px-(--item-pad-x) t-small text-ink-2"
        >
          <span className="min-w-0 truncate">{columns.label}</span>
          {columns.meta ? <span className="shrink-0">{columns.meta}</span> : null}
        </div>
      ) : null}

      {list.searchRefusal ? (
        <div role="status" className="px-(--item-pad-x) py-1" data-tone="caution">
          <OutcomeLine kind="refused" label={list.searchRefusal} />
        </div>
      ) : null}

      {list.reading === "failed" && list.total === 0 ? (
        <div role="status" className="px-(--item-pad-x) py-2" data-tone="caution">
          <OutcomeLine kind="error" label={list.failure ?? "read failed"} />
        </div>
      ) : list.reading === "pending" && list.total === 0 ? (
        <div role="status" className="px-(--item-pad-x) py-2">
          <OutcomeLine kind="busy" label="reading…" />
        </div>
      ) : list.total === 0 ? (
        <div className="px-(--item-pad-x) py-3">
          <EmptyState story="scope" exit={empty.exit}>
            {empty.message}
          </EmptyState>
        </div>
      ) : list.shown === 0 ? (
        <div role="status" className="flex flex-col items-start gap-2 px-(--item-pad-x) py-3">
          <EmptyState story="filter" exit="Clear the search to see all rows">
            {`No matching ${label}`}
          </EmptyState>
          <Button kind="framed" label="Clear search" onClick={() => list.clearSearch()}>
            Clear search
          </Button>
        </div>
      ) : virtualize ? (
        <div
          data-list-body=""
          className="relative w-full"
          style={{ height: `${virtualizer.getTotalSize()}px` }}
        >
          {virtualizer.getVirtualItems().map((vRow) => {
            const entry = list.flat[vRow.index]!;
            return (
              <div
                key={entry.key}
                data-index={vRow.index}
                ref={virtualizer.measureElement}
                className="absolute inset-x-0 top-0"
                style={{ transform: `translateY(${vRow.start}px)` }}
              >
                {renderEntry(entry, vRow.index)}
              </div>
            );
          })}
        </div>
      ) : (
        list.sections.map((section) => {
          const extra = sectionProps?.(section);
          return (
            <section
              key={section.label || "__default"}
              data-list-section=""
              aria-label={section.label || label}
              {...extra}
            >
              {section.label ? (
                <div data-list-section-wrap="">
                  <button
                    type="button"
                    data-list-section-head=""
                    data-disclosure=""
                    data-surface="artifact"
                    aria-expanded={!section.closed}
                    aria-disabled={!section.collapsible || undefined}
                    onClick={() => {
                      if (section.collapsible) list.toggleSection(section.label);
                    }}
                    className="flex h-(--item-h) w-full min-w-0 cursor-pointer items-center gap-1.5 px-(--item-pad-x) t-small t-upper aria-disabled:cursor-default"
                  >
                    <ChevronRight
                      aria-hidden="true"
                      className={cn(
                        "size-3 shrink-0 text-ink-2 transition-transform",
                        !section.closed && "rotate-90",
                      )}
                    />
                    <span className="shrink-0 truncate">{section.label}</span>
                    <span className="shrink-0 face-mono text-ink-mute">{section.total}</span>
                    {section.edits > 0 ? (
                      <span className="shrink-0 face-mono text-ink" data-tone="commit">
                        {`${section.edits} edit`}
                      </span>
                    ) : null}
                    <span
                      data-slot="rule"
                      aria-hidden="true"
                      className="min-w-2 flex-1 hairline-t"
                    />
                  </button>
                </div>
              ) : null}
              <div data-list-body="" className="flex min-w-0 flex-col">
                {section.items.map((entry, idx) => renderEntry(entry, idx))}
              </div>
            </section>
          );
        })
      )}
    </div>
  );
}

export function ListView<T, Sort extends string = string>(props: ListViewProps<T, Sort>) {
  const body = <ListBody {...props} plain={false} />;
  return props.maxHeight ? (
    <Scroll maxHeight={props.maxHeight} className="w-full">
      {body}
    </Scroll>
  ) : (
    body
  );
}

export function PlainList<T, Sort extends string = string>(props: ListViewProps<T, Sort>) {
  const body = <ListBody {...props} plain />;
  return props.maxHeight ? (
    <Scroll maxHeight={props.maxHeight} className="w-full">
      {body}
    </Scroll>
  ) : (
    body
  );
}
