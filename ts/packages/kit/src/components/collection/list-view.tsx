/**
 * Unified ListView, PlainList, useList, useSearchKey, and listColumns built on
 * TanStack Table v9 + Virtual (`engine.ts`) and shared surface primitives (`row.tsx`).
 */
import {
  emptyListSearch,
  listSearchRefusal,
  pickListPill,
  type ListSearch,
} from "@pe/host-contracts/agent";
import { useTable, type ColumnDef, type RowData } from "@tanstack/react-table";
import { ArrowDownWideNarrow, ChevronRight, Filter } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useScopeKeys, type Chord } from "../../keys";
import type { Tone } from "../../lib/token";
import { cn, focusQuiet } from "../../lib/utils";
import type { Ref } from "../lang/attention";
import { Button, ButtonKind } from "../lang/button";
import { OutcomeLine } from "../lang/outcome";
import { Popover, PopoverContent, PopoverTrigger } from "../lang/popover";
import { Scroll, useScroller } from "../lang/scroll";
import type { ValueItems } from "../lang/value";
import {
  COLLECTION_FEATURES,
  VIRTUAL_THRESHOLD,
  compareValues,
  matchesSearchable,
  resolveCollectionSource,
  toggleItem,
  useCollectionVirtualizer,
  useTransitionDraft,
  type ListFacet,
  type ListReading,
  type ListSearchable,
} from "./engine";
import {
  CollectionFeedback,
  Row,
  SearchBox,
  SectionShelf,
  isInteractiveDescendant,
  makeScopeKey,
  scrollDom,
  useSearchKey,
  type RowDivProps,
  type RowState,
  type SearchKeyOwner,
} from "./row";

export { useSearchKey, type SearchKeyOwner };

export interface ListState<Sort extends string = string> {
  search: ListSearch;
  sort: Sort | "";
  closed: readonly string[];
  open: readonly string[];
  selected: readonly string[];
}
export const emptyListState = <Sort extends string = string>(): ListState<Sort> => ({
  search: emptyListSearch(),
  sort: "",
  closed: [],
  open: [],
  selected: [],
});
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
  rows: readonly ListItem<T>[];
  target: HTMLElement | null;
  setTarget: (el: HTMLElement | null) => void;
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

export function listColumns<K extends string>(
  columns: Record<K, { kind: "number" | "bar" | "mark"; priority: 0 | 1 | 2 }>,
): Record<K, { "data-list-column": string; "data-priority": number }> {
  const out = {} as Record<K, { "data-list-column": string; "data-priority": number }>;
  for (const k of Object.keys(columns) as K[]) {
    out[k] = { "data-list-column": columns[k].kind, "data-priority": columns[k].priority };
  }
  return out;
}

const readFacet = <T,>(facet: ListFacet<T>, item: T): string[] => {
  const raw = facet.values(item);
  return raw == null ? [] : Array.isArray(raw) ? raw.filter(Boolean).map(String) : [String(raw)];
};

export function useList<T, Sort extends string = string, Data = readonly T[]>(
  input: ListOptions<T, Sort, Data>,
): ListController<T, Sort> {
  const { items, reading, failure } = resolveCollectionSource(input);
  const select = input.select ?? "single";
  const facets = input.facets ?? [];
  const sortKeys = input.sorts ? (Object.keys(input.sorts) as Sort[]) : [];

  const [internal, setInternal] = useState<ListState<Sort>>(() => ({
    ...emptyListState<Sort>(),
    closed: input.groups?.defaultClosed ?? [],
    ...input.initialState,
    ...(input.persist ? { search: input.persist.search, sort: input.persist.sort } : {}),
  }));
  const base = input.state ?? internal;
  const state: ListState<Sort> = input.persist
    ? { ...base, search: input.persist.search, sort: input.persist.sort }
    : base;

  const [cursor, setCursor] = useState<string | null>(null);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAnchor = useRef<string | null>(null);
  const revealImpl = useRef<((key: string) => void) | null>(null);

  const searchRefusal = facets.length
    ? listSearchRefusal(
        state.search,
        facets.map((f) => f.key),
      )
    : null;
  const filtering = state.search.keywords.trim() !== "" || state.search.pills.length > 0;

  const { parentMap, total, allFacetOptions } = useMemo(() => {
    const parents = new Map<string, string>();
    const all: T[] = [];
    const visit = (nodes: readonly T[], parentKey?: string) => {
      for (const node of nodes) {
        all.push(node);
        const k = input.keyOf(node);
        if (parentKey) parents.set(k, parentKey);
        const kids = input.tree?.childrenOf(node);
        if (kids?.length) visit(kids, k);
      }
    };
    visit(items);
    const facetOpts = new Map<string, string[]>();
    for (const f of facets) {
      const seen = new Set<string>();
      for (const item of all) for (const v of readFacet(f, item)) seen.add(v);
      facetOpts.set(f.key, [...seen].sort(compareValues));
    }
    return { parentMap: parents, total: all.length, allFacetOptions: facetOpts };
  }, [items, input.tree?.childrenOf, input.keyOf, facets]);

  const sortFn = state.sort && input.sorts ? input.sorts[state.sort] : undefined;
  const columns = useMemo<ColumnDef<typeof COLLECTION_FEATURES, RowData, unknown>[]>(
    () => [
      {
        id: "item",
        accessorFn: (row) => (sortFn ? sortFn(row as T) : input.keyOf(row as T)),
        sortFn: (a, b) => compareValues(a.getValue("item"), b.getValue("item")),
      },
    ],
    [sortFn, input.keyOf],
  );

  const table = useTable({
    features: COLLECTION_FEATURES,
    data: items as unknown as RowData[],
    columns,
    getRowId: (row) => input.keyOf(row as T),
    getSubRows: input.tree
      ? (row) => input.tree!.childrenOf(row as T) as unknown as RowData[]
      : undefined,
    filterFromLeafRows: Boolean(input.tree),
    globalFilterFn: (row) =>
      !searchRefusal &&
      matchesSearchable(
        input.search(row.original as T),
        state.search.keywords,
        state.search.pills,
        (f) => {
          const facet = facets.find((x) => x.key === f);
          return facet ? readFacet(facet, row.original as T) : [];
        },
      ),
    state: {
      globalFilter: filtering ? state.search : undefined,
      sorting: state.sort ? [{ id: "item", desc: false }] : [],
      expanded: !input.tree
        ? {}
        : filtering
          ? true
          : Object.fromEntries(state.open.map((k) => [k, true])),
    },
  });

  const collapsibleSet = new Set(input.groups?.collapsible ?? []);
  const closedSet = new Set(state.closed);
  const byGroup = new Map<string, { items: ListItem<T>[]; edits: number }>();
  for (const r of table.getRowModel().rows) {
    const item = r.original as T;
    const key = input.keyOf(item);
    const g = input.groups ? input.groups.of(item) : "";
    const stage = input.stageOf?.(item) ?? "clean";
    const bucket = byGroup.get(g) ?? { items: [], edits: 0 };
    if (stage && stage !== "clean") bucket.edits++;
    bucket.items.push({
      key,
      item,
      depth: r.depth,
      hasChildren: Boolean(input.tree?.childrenOf(item).length),
      expanded: filtering || state.open.includes(key),
      section: g,
      refusal: input.refusalOf?.(item) ?? null,
      stage,
      subject: input.subjectOf?.(item),
    });
    byGroup.set(g, bucket);
  }
  const order = input.groups?.order ?? [];
  const labels = [
    ...order.filter((l) => byGroup.has(l)),
    ...[...byGroup.keys()].filter((l) => !order.includes(l)),
  ];
  const sections: ListSection<T>[] = [];
  const flat: ListItem<T>[] = [];
  for (const label of labels) {
    const { items: groupItems, edits } = byGroup.get(label)!;
    const collapsible = Boolean(input.groups) && collapsibleSet.has(label);
    const closed = collapsible && !filtering && closedSet.has(label);
    sections.push({
      label,
      items: closed ? [] : groupItems,
      total: groupItems.length,
      edits,
      collapsible,
      closed,
    });
    if (!closed) flat.push(...groupItems);
  }

  const live = useRef({ input, state, reading, select, sortKeys, flat, parentMap, filtering });
  live.current = { input, state, reading, select, sortKeys, flat, parentMap, filtering };

  const commit = useCallback(
    (updater: (prev: ListState<Sort>) => ListState<Sort>, immediate = false) => {
      const { input: opts, state: cur, reading: curRead } = live.current;
      const next = updater(cur);
      if (opts.state === undefined) setInternal(next);
      opts.onState?.(next, { reading: curRead });
      if (opts.persist && (next.search !== cur.search || next.sort !== cur.sort)) {
        if (timer.current) clearTimeout(timer.current);
        if (immediate) opts.persist.onChange(next.search, next.sort);
        else {
          timer.current = setTimeout(() => {
            timer.current = null;
            live.current.input.persist?.onChange(next.search, next.sort);
          }, 250);
        }
      }
    },
    [],
  );

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const draft = useTransitionDraft(state.search.keywords, (keywords) =>
    commit((p) => ({ ...p, search: { ...p.search, keywords } }), false),
  );

  const actions = useMemo(() => {
    const patchSearch = (fn: (s: ListSearch) => ListSearch) =>
      commit((p) => ({ ...p, search: fn(p.search) }), true);
    return {
      flushSearch: () => {
        if (!timer.current) return;
        clearTimeout(timer.current);
        timer.current = null;
        live.current.input.persist?.onChange(live.current.state.search, live.current.state.sort);
      },
      pickPill: (field: string, value: string) => patchSearch((s) => pickListPill(s, field, value)),
      removePill: (index: number) =>
        patchSearch((s) => ({ ...s, pills: s.pills.filter((_, i) => i !== index) })),
      clearSearch: () => {
        draft.reset("");
        patchSearch(() => emptyListSearch());
      },
      setSort: (sort: Sort | "") => commit((p) => ({ ...p, sort }), true),
      cycleSort: () => {
        const keys = live.current.sortKeys;
        if (keys.length)
          commit(
            (p) => ({ ...p, sort: keys[(p.sort ? keys.indexOf(p.sort) : -1) + 1] ?? "" }),
            true,
          );
      },
      toggleSection: (label: string) =>
        commit((p) => ({ ...p, closed: toggleItem(p.closed, label) })),
      toggleOpen: (key: string) => commit((p) => ({ ...p, open: toggleItem(p.open, key) })),
      pick: (item: ListItem<T>) => {
        if (item.refusal != null) return;
        const { select: sel, input: opts, reading: curRead } = live.current;
        setCursor(item.key);
        if (sel !== "none") {
          if (sel === "multi") lastAnchor.current = item.key;
          commit((p) => ({ ...p, selected: [item.key] }));
        }
        opts.onPick?.(item.item, { reading: curRead });
      },
      toggleSelect: (key: string, range = false) => {
        const { select: sel, flat: rows } = live.current;
        if (sel === "none") return;
        if (sel === "single") return commit((p) => ({ ...p, selected: [key] }));
        commit((p) => {
          if (range && lastAnchor.current) {
            const keys = rows.map((r) => r.key);
            const [a, b] = [keys.indexOf(lastAnchor.current), keys.indexOf(key)];
            if (a >= 0 && b >= 0) {
              return {
                ...p,
                selected: [
                  ...new Set([...p.selected, ...keys.slice(Math.min(a, b), Math.max(a, b) + 1)]),
                ],
              };
            }
          }
          lastAnchor.current = key;
          return { ...p, selected: toggleItem(p.selected, key) };
        });
      },
      clearSelection: () => commit((p) => (p.selected.length ? { ...p, selected: [] } : p)),
      reveal: (key: string) => {
        const { parentMap: parents, flat: rows, filtering: isFiltering } = live.current;
        const ancestors: string[] = [];
        for (let cur = parents.get(key); cur; cur = parents.get(cur)) ancestors.push(cur);
        const inCurrent = rows.some((x) => x.key === key);
        if (!inCurrent && isFiltering) draft.reset("");
        commit((p) => ({
          ...p,
          search: !inCurrent && isFiltering ? emptyListSearch() : p.search,
          open: ancestors.length ? [...new Set([...p.open, ...ancestors])] : p.open,
          closed: inCurrent ? p.closed : [],
        }));
        setCursor(key);
        queueMicrotask(() => revealImpl.current?.(key));
      },
      bindReveal: (fn: ((key: string) => void) | null) => {
        revealImpl.current = fn;
      },
    };
  }, [commit, draft.reset]);

  const prevFollow = useRef<{ key: string | null; context?: string }>({ key: null });
  useEffect(() => {
    const fs = input.followSelection;
    if (!fs) return;
    const key = typeof fs.key === "function" ? fs.key(flat, state.selected) : fs.key;
    if (key === prevFollow.current.key && fs.context === prevFollow.current.context) return;
    prevFollow.current = { key, context: fs.context };
    if (fs.open?.length) commit((p) => ({ ...p, open: [...new Set([...p.open, ...fs.open!])] }));
    if (key) {
      if (select !== "none" && !state.selected.includes(key))
        commit((p) => ({ ...p, selected: [key] }));
      actions.reveal(key);
    }
  }, [input.followSelection, flat, state.selected, select, commit, actions]);

  return {
    state,
    draftKeywords: draft.draft,
    reading,
    failure,
    total,
    shown: flat.length,
    sections,
    flat,
    rows: flat,
    target,
    setTarget,
    cursor,
    tree: Boolean(input.tree),
    select,
    sortKeys,
    facets,
    searchRefusal,
    allFacetOptions,
    setKeywords: draft.set,
    setCursor,
    ...actions,
  };
}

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
  sectionProps?: (section: ListSection<T>) => Pick<
    HTMLAttributes<HTMLElement>,
    "onDragOver" | "onDrop" | "onDragEnter" | "onDragLeave" | "onContextMenu"
  > & {
    "data-dim"?: boolean;
    "data-tone"?: Tone;
  };
}

function ListBody<T, Sort extends string>(p: ListViewProps<T, Sort> & { plain: boolean }) {
  const { list, "aria-label": label } = p;
  const rootId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const [barHeight, setBarHeight] = useState(0);
  const [filterOpen, setFilterOpen] = useState(false);
  const scroller = useScroller();

  const filtering = list.draftKeywords.trim() !== "" || list.state.search.pills.length > 0;
  const showBar =
    !p.plain && (p.search === "always" || list.total > 7 || filtering || Boolean(list.state.sort));

  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el || !showBar) return setBarHeight(0);
    const update = () => setBarHeight(Math.ceil(el.getBoundingClientRect().height));
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [showBar]);

  const pickable = list.flat.filter((e) => e.refusal == null);
  const virtualize = !p.plain && list.shown >= VIRTUAL_THRESHOLD && list.sections.length <= 1;
  const { virtualizer, items: vItems } = useCollectionVirtualizer({
    count: list.flat.length,
    scrollElement: scroller,
    enabled: virtualize,
    scrollPaddingStart: barHeight,
  });

  useEffect(() => {
    list.setTarget(rootRef.current);
    return () => list.setTarget(null);
  }, [list.setTarget]);

  useEffect(() => {
    list.bindReveal((key) =>
      scrollDom(rootRef.current, `[data-slot="row"][data-key="${CSS.escape(key)}"]`, {
        virtual: virtualize
          ? { virtualizer, index: list.flat.findIndex((r) => r.key === key) }
          : undefined,
        pulse: true,
      }),
    );
    return () => list.bindReveal(null);
  }, [list, virtualize, virtualizer]);

  const moveCursor = (delta: number, extend = false) => {
    if (!pickable.length) return;
    const cur = list.cursor ? pickable.findIndex((r) => r.key === list.cursor) : -1;
    const idx =
      cur < 0
        ? delta > 0
          ? 0
          : pickable.length - 1
        : Math.max(0, Math.min(pickable.length - 1, cur + delta));
    const target = pickable[idx];
    if (!target) return;
    list.setCursor(target.key);
    if (extend && list.select === "multi") list.toggleSelect(target.key, true);
    scrollDom(rootRef.current, `[data-slot="row"][data-key="${CSS.escape(target.key)}"]`, {
      virtual: virtualize
        ? { virtualizer, index: list.flat.findIndex((r) => r.key === target.key) }
        : undefined,
    });
  };

  const navigateTree = (expand: boolean) => {
    const idx = list.flat.findIndex((r) => r.key === list.cursor);
    const cur = idx >= 0 ? list.flat[idx] : null;
    if (!cur) return false;
    if (expand) {
      if (!cur.hasChildren) return false;
      if (!cur.expanded) list.toggleOpen(cur.key);
      else if ((list.flat[idx + 1]?.depth ?? -1) > cur.depth)
        list.setCursor(list.flat[idx + 1]!.key);
      return;
    }
    if (cur.hasChildren && cur.expanded) list.toggleOpen(cur.key);
    else if (cur.depth > 0) {
      for (let i = idx - 1; i >= 0; i--) {
        if (list.flat[i]!.depth < cur.depth) {
          list.setCursor(list.flat[i]!.key);
          return;
        }
      }
    } else if (cur.section) list.toggleSection(cur.section);
  };

  const multi = () => list.select === "multi";
  const lk = (hotkey: Chord, keyLabel: string, run: () => boolean | void, avail?: () => boolean) =>
    makeScopeKey(
      hotkey,
      keyLabel,
      (e) => (isInteractiveDescendant(e.target) ? false : run()),
      avail,
    );

  useScopeKeys(
    [
      lk("ArrowDown", "Next row", () => moveCursor(1)),
      lk("ArrowUp", "Previous row", () => moveCursor(-1)),
      lk("Shift+ArrowDown", "Extend selection down", () => moveCursor(1, true), multi),
      lk("Shift+ArrowUp", "Extend selection up", () => moveCursor(-1, true), multi),
      lk("Home", "First row", () => pickable[0] && list.setCursor(pickable[0].key)),
      lk("End", "Last row", () => pickable.at(-1) && list.setCursor(pickable.at(-1)!.key)),
      lk("Enter", "Open row", () => {
        const active = list.flat.find((r) => r.key === list.cursor);
        return active ? list.pick(active) : false;
      }),
      lk(
        "Space",
        "Toggle selection",
        () => (list.cursor ? list.toggleSelect(list.cursor) : false),
        multi,
      ),
      lk(
        "ArrowRight",
        "Expand branch",
        () => navigateTree(true),
        () => list.tree,
      ),
      lk(
        "ArrowLeft",
        "Collapse branch",
        () => navigateTree(false),
        () => list.tree,
      ),
      lk("Escape", "Clear search or selection", () =>
        filtering ? list.clearSearch() : list.state.selected.length ? list.clearSelection() : false,
      ),
    ],
    rootRef,
  );

  const rowDomId = (key: string) => `${rootId}-row-${key}`;

  const renderEntry = (entry: ListItem<T>, index: number) => {
    const parts = p.row(entry.item);
    const open = Boolean(p.detail && list.state.open.includes(entry.key));
    const toggle = p.detail && (
      <Button
        icon={
          <ChevronRight
            aria-hidden="true"
            className={cn("size-3 transition-transform", open && "rotate-90")}
          />
        }
        label={open ? "Close details" : "Open details"}
        onClick={(e) => {
          e.stopPropagation();
          list.toggleOpen(entry.key);
        }}
      />
    );
    const band =
      open && p.detail ? (
        <div data-list-detail="" className="min-w-0 hairline-b py-1">
          {p.detail(entry.item)}
        </div>
      ) : (
        parts.band
      );
    const onClick = (e: React.MouseEvent) =>
      list.select === "multi" && (e.metaKey || e.ctrlKey || e.shiftKey)
        ? list.toggleSelect(entry.key, e.shiftKey)
        : list.pick(entry);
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
        cursor={list.cursor === entry.key}
        selected={list.state.selected.includes(entry.key)}
        stage={parts.stage ?? entry.stage}
        refusal={parts.refusal ?? entry.refusal}
        subject={entry.subject}
        actions={
          parts.actions || toggle ? (
            <>
              {parts.actions}
              {toggle}
            </>
          ) : undefined
        }
        onClick={onClick}
        band={band}
      />
    );
  };

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !list.draftKeywords && list.state.search.pills.length) {
      e.preventDefault();
      list.removePill(list.state.search.pills.length - 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (filtering) list.clearSearch();
      else focusQuiet(rootRef.current);
    } else if (e.key === "ArrowDown" && pickable.length) {
      e.preventDefault();
      list.setCursor(pickable[0]!.key);
      focusQuiet(rootRef.current);
    }
  };

  const pills = list.state.search.pills.map((pill, i) => ({
    key: `${pill.field}:${pill.value}:${i}`,
    label: `${pill.field}: ${pill.value}`,
    title: `Filter ${pill.field} = ${pill.value}`,
    onRemove: () => list.removePill(i),
  }));

  const facetMenu = list.facets.length > 0 && (
    <Popover open={filterOpen} onOpenChange={setFilterOpen}>
      <PopoverTrigger render={<Button icon={Filter} label="Filter" pressed={pills.length > 0} />} />
      <PopoverContent className="flex w-64 flex-col gap-2 p-2">
        {list.facets.map((facet) => (
          <div key={facet.key} className="flex flex-col gap-1">
            <span className="t-small t-upper">{facet.label}</span>
            <div className="flex flex-wrap gap-1">
              {(list.allFacetOptions.get(facet.key) ?? []).slice(0, 20).map((val) => (
                <Button
                  key={val}
                  kind="framed"
                  label={`${facet.label}: ${val}`}
                  onClick={() => (list.pickPill(facet.key, val), setFilterOpen(false))}
                >
                  {val}
                </Button>
              ))}
            </div>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );

  const renderSection = (section: ListSection<T>) => (
    <section
      key={section.label || "__default"}
      data-list-section=""
      aria-label={section.label || label}
      {...p.sectionProps?.(section)}
    >
      {Boolean(section.label) && (
        <SectionShelf
          sticky
          label={section.label}
          count={section.total}
          edits={section.edits}
          expanded={!section.closed}
          collapsible={section.collapsible}
          onToggle={() => list.toggleSection(section.label)}
        />
      )}
      <div data-list-body="" className="flex min-w-0 flex-col">
        {section.items.map(renderEntry)}
      </div>
    </section>
  );

  return (
    <div
      ref={rootRef}
      data-list-view=""
      data-reading={list.reading}
      role={list.tree ? "tree" : "listbox"}
      aria-label={label}
      aria-busy={list.reading === "pending" || undefined}
      aria-activedescendant={list.cursor ? rowDomId(list.cursor) : undefined}
      aria-multiselectable={list.select === "multi" || undefined}
      tabIndex={0}
      className="relative flex min-w-0 flex-col outline-none"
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
              <SearchBox
                value={list.draftKeywords}
                onChange={list.setKeywords}
                onClear={list.clearSearch}
                onBlur={list.flushSearch}
                onKeyDown={handleSearchKeyDown}
                ariaLabel={`Search ${label}`}
                placeholder={`Search ${label.toLowerCase()}…`}
                showClear={filtering}
                region={() => rootRef.current}
                pills={pills}
              />
              {facetMenu}
              {list.sortKeys.length > 0 && (
                <Button
                  icon={ArrowDownWideNarrow}
                  label={list.state.sort ? `Sorted by ${list.state.sort}` : "Sort"}
                  pressed={Boolean(list.state.sort)}
                  onClick={list.cycleSort}
                />
              )}
              {list.reading === "pending" && list.total > 0 && (
                <OutcomeLine kind="busy" label="reading…" />
              )}
            </ButtonKind>
          </div>
          {p.header}
        </div>
      ) : (
        (p.header ?? null)
      )}

      {p.columns && (
        <div
          role="presentation"
          className="flex h-(--item-h) min-w-0 items-center justify-between gap-2 hairline-b px-(--item-pad-x) t-small text-ink-2"
        >
          <span className="min-w-0 truncate">{p.columns.label}</span>
          {p.columns.meta != null && <span className="shrink-0">{p.columns.meta}</span>}
        </div>
      )}

      {Boolean(list.searchRefusal) && (
        <div role="status" className="px-(--item-pad-x) py-1" data-tone="caution">
          <OutcomeLine kind="refused" label={list.searchRefusal!} />
        </div>
      )}

      <CollectionFeedback
        reading={list.reading}
        failure={list.failure}
        total={list.total}
        shown={list.shown}
        empty={p.empty}
        filteredLabel={label}
        onClearFilter={list.clearSearch}
      />

      {list.shown > 0 &&
        (vItems ? (
          <div
            data-list-body=""
            className="relative w-full"
            style={{ height: `${virtualizer.getTotalSize()}px` }}
          >
            {vItems.map((v) => {
              const entry = list.flat[v.index]!;
              return (
                <div
                  key={entry.key}
                  data-index={v.index}
                  ref={virtualizer.measureElement}
                  className="absolute inset-x-0 top-0"
                  style={{ transform: `translateY(${v.start}px)` }}
                >
                  {renderEntry(entry, v.index)}
                </div>
              );
            })}
          </div>
        ) : (
          list.sections.map(renderSection)
        ))}
    </div>
  );
}

const renderList = <T, Sort extends string>(props: ListViewProps<T, Sort>, plain: boolean) =>
  props.maxHeight ? (
    <Scroll maxHeight={props.maxHeight} className="w-full">
      <ListBody {...props} plain={plain} />
    </Scroll>
  ) : (
    <ListBody {...props} plain={plain} />
  );

export const ListView = <T, Sort extends string = string>(props: ListViewProps<T, Sort>) =>
  renderList(props, false);
export const PlainList = <T, Sort extends string = string>(props: ListViewProps<T, Sort>) =>
  renderList(props, true);
