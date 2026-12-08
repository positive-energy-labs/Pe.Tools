import { startTransition, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { emptyListSearch, type ListSearch, type Reading } from "@pe/agent-contracts";

import { land } from "./land";
import { rowRevit, rowUniqueIds } from "./revit-target";
import type { Ref } from "./attention";
import { rowDamage } from "../master-table/model";
import { wordMatches } from "../master-table/view";
import { valueRows, type ValueItems } from "./value";
import { useScopeKeys, actionScopeKeys, type ActionDefinition, type ScopeKey } from "../../keys";
import type { RowState } from "./row";

export { ValueScope, usePaneValue, valueRows, useValue } from "./value";
export type { ValueHandle } from "./value";

export const VIRTUAL_FROM = 60;
/** Rows drawn past the viewport, in viewport heights per side, from the measured row height:
 *  covers a main-thread stall of 2V / fling speed (V=800px: 400 ms at 4000 px/s). */
export const OVERSCAN_VIEWPORTS = 2;

type Virtual = Virtualizer<HTMLElement, Element>;
/** Overscan is a rule, not a count: OVERSCAN_VIEWPORTS of the last pass's average row, per side. */
export function overscanRows(
  last: Virtual | null,
  scroller: HTMLElement | null,
  count: number,
  estimate: number,
) {
  const viewport = last?.scrollRect?.height ?? scroller?.clientHeight ?? 0;
  const average = (last && count && last.getTotalSize() / count) || estimate;
  return Math.max(1, Math.ceil((OVERSCAN_VIEWPORTS * viewport) / average));
}

type SelectMode = "none" | "single" | "multi";
/** Provenance supplied by the reading owner, never inferred from retained items. */
export type ListReading = "ready" | "pending" | "failed";

/** Keep the observation's lifecycle beside its rows, including the owner's retained previous read. */
export function listOf<T, Item>(reading: Reading<T>, rows: (value: T) => readonly Item[]) {
  const value =
    reading.state === "ready"
      ? reading.observation
      : "previous" in reading
        ? reading.previous
        : undefined;
  const items = value === undefined ? [] : rows(value);
  return {
    items,
    rows: items,
    status: (reading.state === "ready"
      ? "ready"
      : reading.state === "failed"
        ? "failed"
        : "pending") as ListReading,
    failure: reading.state === "failed" ? reading.message : undefined,
  };
}

export interface ReadingContext {
  reading: ListReading;
}

const LIST_ACTIONS = {
  next: {
    id: "list.next",
    label: "Next row",
    description: "move down the list",
    bindings: ["ArrowDown"],
  },
  previous: {
    id: "list.previous",
    label: "Previous row",
    description: "move up the list",
    bindings: ["ArrowUp"],
  },
  first: {
    id: "list.first",
    label: "First row",
    description: "jump to the first row",
    bindings: ["Home"],
  },
  last: {
    id: "list.last",
    label: "Last row",
    description: "jump to the last row",
    bindings: ["End"],
  },
  pick: {
    id: "list.pick",
    label: "Choose",
    description: "pick the highlighted row",
    bindings: ["Enter"],
  },
  back: {
    id: "list.back",
    label: "Clear or close",
    description: "clear search or selection",
    bindings: ["Escape"],
  },
} satisfies Record<string, Omit<ActionDefinition, "invoke">>;

export interface CollectionOptions<T> {
  items: readonly T[];
  keyOf: (item: T) => string;
  labelOf: (item: T) => string;
  select?: SelectMode;
  /** Long navigation lists activate on Enter/plain click; multi tables toggle. */
  multiAction?: "toggle" | "activate";
  selected?: readonly string[];
  onSelectedChange?: (keys: string[], context: ReadingContext) => void;
  onPick?: (item: T, context: ReadingContext) => void;
  status?: ListReading;
  refusalOf?: (item: T) => string | null | undefined;
  onEscape?: () => void;
  target: HTMLElement | null;
  scrollCursor?: boolean;
}

/** A row control owns its native keys; list keys ignore embedded inputs/buttons. */
function collectionKey(definition: ScopeKey, region: HTMLElement | null): ScopeKey {
  return {
    ...definition,
    callback: (event, context) => {
      if (event.isComposing || event.keyCode === 229) return;
      const control =
        event.target instanceof Element
          ? event.target.closest(
              'input,textarea,select,button,a[href],[contenteditable="true"],[role="textbox"],[role="combobox"],.dl-cell',
            )
          : null;
      const row = control?.closest(".dl-row");
      if (
        event.key === " " &&
        control?.matches(
          'input,textarea,[contenteditable="true"],[role="textbox"],[role="combobox"]',
        )
      )
        return;
      if (control !== region && control?.closest("[data-list-search]") && region?.contains(control))
        return;
      if (row && region?.contains(row)) return;
      if (definition.options?.preventDefault !== false) event.preventDefault();
      if (definition.options?.stopPropagation !== false) event.stopPropagation();
      definition.callback(event, context);
    },
    options: {
      ...definition.options,
      ignoreInputs: false,
      preventDefault: false,
      stopPropagation: false,
    },
  };
}

/** Keyboard cursor and selection owner for virtualized lists and tables. */
export function useCollection<T>(options: CollectionOptions<T>) {
  const { keyOf, select = "none", status: remote = "ready" } = options;
  const listId = useId();
  const [cursorKey, setOwnCursor] = useState<string | null>(null);
  const [steer, setSteer] = useState(0);
  const setCursorKey = (key: string | null, steered = false) => {
    if (steered) setSteer((serial) => serial + 1);
    if (key !== cursorKey) setOwnCursor(key);
  };
  const [anchor, setAnchor] = useState<string | null>(null);
  const [ownSelection, setOwnSelection] = useState<string[]>([]);
  const selectedKeys = options.selected ?? ownSelection;
  const setSelected = (keys: string[]) => {
    if (options.selected === undefined) setOwnSelection(keys);
    options.onSelectedChange?.(keys, { reading: remote });
  };

  const visible = useMemo(
    () => options.items.map((item) => ({ kind: "item" as const, key: keyOf(item), item })),
    [options.items, keyOf],
  );
  const pickable = visible.filter((row) => !options.refusalOf?.(row.item));
  const cursor = pickable.find((row) => row.key === cursorKey);

  const moveBy = (step: number) => {
    if (!pickable.length) return;
    const at = cursor ? pickable.indexOf(cursor) : -1;
    const next = pickable[Math.max(0, Math.min(pickable.length - 1, at + step))]!;
    setCursorKey(next.key, true);
    return next;
  };
  const toggle = (key: string) =>
    setSelected(
      selectedKeys.includes(key) ? selectedKeys.filter((k) => k !== key) : [...selectedKeys, key],
    );
  const range = (key: string) => {
    const keys = pickable.map((row) => row.key);
    const from = keys.indexOf(anchor ?? cursor?.key ?? key);
    const to = keys.indexOf(key);
    if (from < 0 || to < 0) return setSelected([key]);
    const span = keys.slice(Math.min(from, to), Math.max(from, to) + 1);
    setSelected([...new Set([...selectedKeys, ...span])]);
  };

  const pick = (row: (typeof visible)[number] | undefined, shift = false, toggling = false) => {
    if (!row) return;
    setCursorKey(row.key);
    if (options.refusalOf?.(row.item)) return;
    if (select === "multi") {
      if (shift) {
        range(row.key);
        return;
      }
      if (toggling || options.multiAction !== "activate") {
        toggle(row.key);
        setAnchor(row.key);
        return;
      }
    }
    if (select === "single") setSelected([row.key]);
    options.onPick?.(row.item, { reading: remote });
  };

  const keys: ScopeKey[] = (
    [
      ...actionScopeKeys([
        { ...LIST_ACTIONS.next, invoke: () => void moveBy(1) },
        { ...LIST_ACTIONS.previous, invoke: () => void moveBy(-1) },
        { ...LIST_ACTIONS.first, invoke: () => void moveBy(-Infinity) },
        { ...LIST_ACTIONS.last, invoke: () => void moveBy(Infinity) },
        { ...LIST_ACTIONS.pick, invoke: () => pick(cursor) },
        { ...LIST_ACTIONS.back, invoke: () => options.onEscape?.() },
      ]),
      ...(select === "multi"
        ? [
            {
              hotkey: "Space" as const,
              callback: () => pick(cursor, false, true),
              label: "toggle",
              says: "add or remove the row",
            },
            {
              hotkey: "Shift+ArrowDown" as const,
              callback: () => {
                const next = moveBy(1);
                if (next) range(next.key);
              },
              label: "extend down",
              says: "extend the selection over the visible rows",
            },
            {
              hotkey: "Shift+ArrowUp" as const,
              callback: () => {
                const next = moveBy(-1);
                if (next) range(next.key);
              },
              label: "extend up",
              says: "extend the selection over the visible rows",
            },
          ]
        : []),
    ] satisfies ScopeKey[]
  ).map((definition) => collectionKey(definition, options.target));
  useScopeKeys(keys, options.target);

  const optionId = (key: string) => `${listId}-${key.replace(/[^\w-]/g, "_")}`;
  const cursorId = cursor ? optionId(cursor.key) : null;
  useEffect(() => {
    land(cursorId ? document.getElementById(cursorId) : null, {
      requested: steer > 0 && options.scrollCursor !== false,
    });
  }, [steer]);

  return {
    visible,
    reading: remote,
    cursor: cursor?.key ?? null,
    setCursor: setCursorKey,
    steer,
    selected: selectedKeys,
    pick: (key: string, shift = false, toggling = false) =>
      pick(
        visible.find((row) => row.key === key),
        shift,
        toggling,
      ),
    listProps: {
      id: listId,
      "aria-busy": remote === "pending" || undefined,
      "data-reading": remote,
      role: "listbox",
      "aria-multiselectable": select === "multi" || undefined,
    },
    inputProps: {
      "aria-activedescendant": cursor ? optionId(cursor.key) : undefined,
    },
    rowProps: (key: string) => ({
      id: optionId(key),
      role: "option",
      "data-key": key,
      cursor: key === cursor?.key,
      selected: select === "none" ? undefined : selectedKeys.includes(key),
      onMouseMove: () => setCursorKey(key),
      onClick: (event: { shiftKey: boolean; ctrlKey?: boolean; metaKey?: boolean }) =>
        pick(
          visible.find((row) => row.key === key),
          event.shiftKey,
          event.ctrlKey || event.metaKey,
        ),
    }),
  };
}

export type Collection<T> = ReturnType<typeof useCollection<T>>;

/** All persisted list state is data; routes may own it in their address. */
export interface ListState<Sort extends string = string> {
  search: ListSearch;
  sort: Sort | "";
  closed: readonly string[];
  /** Expanded tree nodes and inline details, keyed by data identity. */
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

/** The shared address seam: the sink owns keywords and ordering. */
export interface ListPersist<Sort extends string = string> {
  scope?: string;
  search: ListSearch;
  sort: Sort | "";
  onChange: (search: ListSearch, sort: Sort | "") => void;
}

interface ListOptionsBase<T, Sort extends string = string> {
  persist?: ListPersist<Sort>;
  followSelection?: {
    key:
      | string
      | null
      | ((rows: readonly ListItem<T>[], selected: readonly string[]) => string | null);
    context?: string;
    open?: readonly string[];
  };
  items: readonly T[];
  keyOf: (item: T) => string;
  search: (item: T) => {
    text: readonly (string | number | null | undefined)[];
    ids?: readonly number[];
  };
  subjectOf?: (item: T) => Ref | undefined;
  scope?: string;
  sorts?: Readonly<Record<Sort, (item: T) => string | number | undefined>>;
  groups?: {
    of: (item: T) => string;
    order?: readonly string[];
    collapsible?: readonly string[];
    defaultClosed?: readonly string[];
  };
  tree?: { childrenOf: (item: T) => readonly T[] };
  stageOf?: (item: T) => RowState["stage"];
  select?: SelectMode;
  state?: ListState<Sort>;
  initialState?: Partial<ListState<Sort>>;
  onState?: (state: ListState<Sort>, context: ReadingContext) => void;
  status?: ListReading;
  failure?: string;
  onPick?: (item: T, context: ReadingContext) => void;
  refusalOf?: (item: T) => string | null | undefined;
}

export type ListOptions<T, Sort extends string = string, Data = readonly T[]> = Omit<
  ListOptionsBase<T, Sort>,
  "items"
> &
  ValueItems<T, Data>;

export interface ListItem<T> extends Pick<RowState, "revit" | "uniqueIds" | "damage"> {
  subject?: Ref;
  key: string;
  item: T;
  depth: number;
  ancestors: readonly string[];
  section: string;
  branch: boolean;
  hit: boolean;
}

export interface ListSearchable {
  text: readonly (string | number | null | undefined)[];
  ids?: readonly number[];
}

export function listWordMatches(searchable: ListSearchable, word: string): boolean {
  return (
    (/^\d+$/.test(word) && !!searchable.ids?.includes(Number(word))) ||
    searchable.text.some((value) => value != null && wordMatches(String(value), word))
  );
}

const wordsOf = (keywords: string) => keywords.toLowerCase().match(/\S+/g) ?? [];

/** Keyword filtering, sorting, sections and tree order for virtualized ListView. */
export function listModel<T, Sort extends string>(
  options: ListOptionsBase<T, Sort>,
  state: ListState<Sort>,
  searchIndex?: ReadonlyMap<T, ListSearchable>,
) {
  const all: ListItem<T>[] = [];
  const visit = (items: readonly T[], ancestors: readonly string[], section?: string) => {
    for (const item of items) {
      const key = options.keyOf(item);
      const children = options.tree?.childrenOf(item) ?? [];
      const group = section ?? options.groups?.of(item) ?? "";
      all.push({
        subject: options.subjectOf?.(item),
        revit:
          rowRevit(item) ??
          (searchIndex?.get(item) ?? options.search(item)).ids ??
          rowRevit(undefined, key),
        uniqueIds: rowUniqueIds(item),
        damage: rowDamage(item),
        key,
        item,
        depth: ancestors.length,
        ancestors,
        section: group,
        branch: children.length > 0,
        hit: false,
      });
      visit(children, [...ancestors, key], group);
    }
  };
  visit(options.items, []);
  const sortKey = state.sort;
  const words = wordsOf(state.search.keywords);
  const matching =
    words.length === 0
      ? all
      : all.filter((row) => {
          const searchable = searchIndex?.get(row.item) ?? options.search(row.item);
          return words.every((word) => listWordMatches(searchable, word));
        });
  const included = new Set(matching.flatMap((row) => [row.key, ...row.ancestors]));
  const filtering = words.length > 0;
  const sort = sortKey ? options.sorts?.[sortKey] : undefined;
  const matched = new Set(matching.map((row) => row.key));
  const ordered = all
    .filter((row) => included.has(row.key))
    .map((row) => (filtering && matched.has(row.key) ? { ...row, hit: true } : row))
    .sort((a, b) => {
      if (!sort) return 0;
      const x = sort(a.item),
        y = sort(b.item);
      return x === y
        ? 0
        : x === undefined
          ? -1
          : y === undefined
            ? 1
            : typeof x === "number" && typeof y === "number"
              ? x - y
              : String(x).localeCompare(String(y));
    });
  const sectionKeys = [
    ...new Set([...(options.groups?.order ?? []), ...ordered.map((row) => row.section)]),
  ];
  const bySection = new Map<string, ListItem<T>[]>();
  for (const row of ordered) {
    const members = bySection.get(row.section) ?? [];
    members.push(row);
    bySection.set(row.section, members);
  }
  const sections = sectionKeys
    .map((key) => {
      const members = bySection.get(key) ?? [];
      const children = new Map<string | undefined, ListItem<T>[]>();
      for (const row of members) {
        const parent = row.ancestors.at(-1);
        const siblings = children.get(parent) ?? [];
        siblings.push(row);
        children.set(parent, siblings);
      }
      const rows: ListItem<T>[] = [];
      const append = (parent: string | undefined) => {
        for (const row of children.get(parent) ?? []) {
          rows.push(row);
          if (filtering || state.open.includes(row.key)) append(row.key);
        }
      };
      append(undefined);
      return {
        key,
        label: key,
        count: members.length,
        edit: members.filter((row) => options.stageOf?.(row.item) === "edit").length,
        collapsible:
          !!options.groups &&
          (!options.groups.collapsible || options.groups.collapsible.includes(key)),
        closed: state.closed.includes(key),
        rows,
      };
    })
    .filter((section) => section.count > 0);
  return {
    all,
    sections,
    sort: sortKey,
    filtering,
    total: all.length,
    shown: matching.length,
  };
}

const listRowKey = (row: { key: string }) => row.key;

/** Virtualized list controller: keyword filter, sort, sections, tree, keyboard cursor, reveal. */
export function useList<T, Sort extends string = string, Data = readonly T[]>(
  input: ListOptions<T, Sort, Data>,
) {
  const options: ListOptionsBase<T, Sort> = input.value
    ? { ...input, ...valueRows(input.value, input.rowsOf) }
    : { ...input, items: input.items! };
  const [ownState, setOwnState] = useState<ListState<Sort>>(() => ({
    ...emptyListState<Sort>(),
    closed: options.groups?.defaultClosed ?? [],
    ...options.initialState,
  }));
  const local = options.state ?? ownState;
  const source = options.persist
    ? { ...local, search: options.persist.search, sort: options.persist.sort }
    : local;
  const sourceKey = JSON.stringify(source.search);
  const scope = options.scope ?? options.persist?.scope ?? "";
  const [draft, setDraft] = useState({ sourceKey, scope, search: source.search });
  const published = useRef(new Set<string>());
  const reset = useRef(0);
  const publication = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  let currentSearch = draft.search;
  if (draft.sourceKey !== sourceKey || draft.scope !== scope) {
    const acknowledged = draft.scope === scope && published.current.delete(sourceKey);
    currentSearch =
      acknowledged && JSON.stringify(draft.search) !== sourceKey ? draft.search : source.search;
    if (!acknowledged) {
      published.current.clear();
      reset.current++;
    }
    clearTimeout(publication.current);
    setDraft({ sourceKey, scope, search: currentSearch });
  }
  const state = { ...source, search: currentSearch };
  const latest = useRef({ options, state, sourceKey, scope });
  latest.current = { options, state, sourceKey, scope };
  const publish = (next: ListState<Sort>) => {
    clearTimeout(publication.current);
    const { options: current } = latest.current;
    published.current.add(JSON.stringify(next.search));
    if (!current.state) setOwnState(next);
    current.onState?.(next, { reading: current.status ?? "ready" });
    if (
      current.persist &&
      (JSON.stringify(next.search) !== JSON.stringify(current.persist.search) ||
        next.sort !== current.persist.sort)
    )
      current.persist.onChange(next.search, next.sort);
  };
  useEffect(() => {
    if (
      JSON.stringify(currentSearch) === sourceKey ||
      published.current.has(JSON.stringify(currentSearch))
    )
      return;
    publication.current = setTimeout(
      () => startTransition(() => publish(latest.current.state)),
      250,
    );
    return () => clearTimeout(publication.current);
  }, [currentSearch, sourceKey, scope]);
  const setState = (next: ListState<Sort>) => {
    setDraft({ sourceKey, scope, search: next.search });
    publish(next);
  };
  const setSearch = (search: ListSearch) => setState({ ...state, search });
  const searchIndex = useMemo(() => {
    const index = new Map<T, ListSearchable>();
    const visit = (items: readonly T[]) => {
      for (const item of items) {
        index.set(item, options.search(item));
        if (options.tree) visit(options.tree.childrenOf(item));
      }
    };
    visit(options.items);
    return index;
  }, [options.items, options.search, options.tree?.childrenOf]);
  const model = useMemo(
    () => listModel(options, state, searchIndex),
    [
      options.items,
      options.keyOf,
      searchIndex,
      options.subjectOf,
      options.tree?.childrenOf,
      options.groups?.of,
      JSON.stringify(options.groups?.order),
      JSON.stringify(options.groups?.collapsible),
      options.stageOf,
      state.sort ? options.sorts?.[state.sort] : undefined,
      state.sort,
      JSON.stringify(state.search),
      JSON.stringify(state.open),
      JSON.stringify(state.closed),
    ],
  );
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const rows = useMemo(
    () => model.sections.flatMap((section) => (section.closed ? [] : section.rows)),
    [model],
  );
  const labelOfRow = useCallback(
    (row: ListItem<T>) => String(searchIndex.get(row.item)?.text[0] ?? row.key),
    [searchIndex],
  );
  const collection = useCollection({
    items: rows,
    status: options.status,
    keyOf: listRowKey,
    labelOf: labelOfRow,
    select: options.select ?? "single",
    selected: state.selected,
    multiAction: "activate",
    onSelectedChange: (selected) => setState({ ...state, selected }),
    refusalOf: (row) => options.refusalOf?.(row.item),
    onPick: (row, context) => options.onPick?.(row.item, context),
    onEscape: () => {
      if (state.search.keywords) setSearch({ ...state.search, keywords: "" });
      else setState({ ...state, selected: [] });
    },
    target,
    scrollCursor: false,
  });
  const toggleOpen = (key: string) =>
    setState({
      ...state,
      open: state.open.includes(key)
        ? state.open.filter((each) => each !== key)
        : [...state.open, key],
    });
  const cursor = rows.find((row) => row.key === collection.cursor);
  useScopeKeys(
    (
      [
        {
          hotkey: "ArrowRight",
          label: "Open row",
          says: "Open the tree node or move into its children",
          callback: () => {
            if (!cursor) return;
            if (cursor.branch && !state.open.includes(cursor.key)) toggleOpen(cursor.key);
            else {
              const child = rows.find((row) => row.ancestors.at(-1) === cursor.key);
              if (child) collection.setCursor(child.key, true);
            }
          },
          options: { ignoreInputs: false },
        },
        {
          hotkey: "ArrowLeft",
          label: "Close row",
          says: "Close the tree node or move to its parent",
          callback: () => {
            if (!cursor) return;
            if (state.open.includes(cursor.key)) toggleOpen(cursor.key);
            else if (cursor.ancestors.length) collection.setCursor(cursor.ancestors.at(-1)!, true);
            else if (options.groups)
              setState({ ...state, closed: [...new Set([...state.closed, cursor.section])] });
          },
          options: { ignoreInputs: false },
        },
      ] satisfies ScopeKey[]
    ).map((definition) => collectionKey(definition, target)),
    target,
  );
  const [revealRequest, setRevealRequest] = useState<{ key: string; serial: number } | null>(null);
  const reveal = (key: string) => {
    const row = model.all.find((each) => each.key === key);
    if (!row) return;
    setState({
      ...state,
      search: rows.some((each) => each.key === key) ? state.search : emptyListSearch(),
      closed: state.closed.filter((each) => each !== row.section),
      open: [...new Set([...state.open, ...row.ancestors])],
    });
    collection.setCursor(key);
    setRevealRequest((previous) => ({ key, serial: (previous?.serial ?? 0) + 1 }));
  };
  const follow = options.followSelection;
  const followKey =
    typeof follow?.key === "function" ? follow.key(model.all, state.selected) : follow?.key;
  const followedContext = useRef<string | undefined>(undefined);
  const pendingReveal = useRef<string | null>(null);
  useEffect(() => {
    if (!follow) return;
    const changedContext = followedContext.current !== (follow.context ?? "");
    followedContext.current = follow.context ?? "";
    const selected = model.all.find((row) => row.key === followKey);
    const context = changedContext ? model.all.filter((row) => follow.open?.includes(row.key)) : [];
    pendingReveal.current = selected?.key ?? null;
    setState({
      ...state,
      selected: selected ? [selected.key] : [],
      closed: state.closed.filter((key) => key !== selected?.section),
      open: [
        ...new Set([
          ...state.open,
          ...context.flatMap((row) => [...row.ancestors, row.key]),
          ...(selected?.ancestors ?? []),
        ]),
      ],
    });
    // Selection identity, rather than rerenders, owns the one opening move.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followKey, follow?.context]);
  useEffect(() => {
    const key = pendingReveal.current;
    if (key && state.selected.includes(key) && rows.some((row) => row.key === key)) {
      pendingReveal.current = null;
      reveal(key);
    }
  });
  return {
    ...model,
    failure: options.failure,
    state,
    setState,
    collection,
    target,
    setTarget,
    rows,
    revealRequest,
    setSearch,
    clearSearch: () => setSearch(emptyListSearch()),
    scope,
    reset: reset.current,
    setKeywords: (keywords: string) => {
      setDraft({ sourceKey, scope, search: { ...state.search, keywords } });
      collection.setCursor(null);
    },
    flush: () => {
      if (JSON.stringify(latest.current.state.search) !== latest.current.sourceKey)
        publish(latest.current.state);
    },
    setSort: (sort: Sort | "") => setState({ ...state, sort }),
    sorts: Object.keys(options.sorts ?? {}) as Sort[],
    toggleOpen,
    toggleSection: (key: string) =>
      setState({
        ...state,
        closed: state.closed.includes(key)
          ? state.closed.filter((each) => each !== key)
          : [...state.closed, key],
      }),
    reveal,
    tree: !!options.tree,
    grouped: !!options.groups,
    stageOf: options.stageOf,
    refusalOf: options.refusalOf,
  };
}

export type ListController<T, Sort extends string = string> = ReturnType<typeof useList<T, Sort>>;
