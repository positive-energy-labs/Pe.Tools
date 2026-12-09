import type { Tone } from "../../lib/token";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type HTMLAttributes,
  type RefObject,
} from "react";
import { ArrowDownWideNarrow, ChevronDown, ChevronRight, ChevronUp, X } from "lucide-react";

import { Button, ButtonKind } from "./button";
import { overscanRows, VIRTUAL_FROM, type ListController, type ListItem } from "./collection";
import { assertScrollOwner, Scroll, useRowHeight, useScroller } from "./scroll";
import { EmptyState } from "./empty";
import { inputRecipe } from "./input";
import { ScopeGestures, useScopeKeys, useScopeLive } from "../../keys";
import { OutcomeLine } from "./outcome";
import { land } from "./land";
import { Row, type RowProps } from "./row";
import { useTeach } from "./use-teach";
import { focusQuiet } from "../../lib/utils";
import "./lang.css";

export interface SearchKeyOwner {
  region: () => HTMLElement | null;
  focus: () => void;
  available?: () => boolean;
}
const searchTargets = new Set<SearchKeyOwner>();
const searchListeners = new Set<() => void>();
const subscribeSearch = (listener: () => void) => {
  searchListeners.add(listener);
  return () => {
    searchListeners.delete(listener);
  };
};
const searchLeader = () => searchTargets.values().next().value ?? null;
const noSearchLeader = () => null;

function pickSearchTarget(): SearchKeyOwner | null {
  const all = [...searchTargets].filter((t) => t.available?.() !== false);
  const active = document.activeElement;
  return (
    all.find((t) => active && t.region()?.contains(active)) ??
    all.find((t) => t.region()?.matches(":hover")) ??
    all[0] ??
    null
  );
}

/** Register `/` search focus intent; the first mounted registration owns the sole body binding. */
export function useSearchKey(owner: SearchKeyOwner) {
  const live = useScopeLive();
  useTeach(
    { kind: "search", label: "Search", fields: [], syntax: ["/ focuses search"] },
    owner.available?.() !== false,
  );
  const latest = useRef<SearchKeyOwner | null>(null);
  latest.current = live ? owner : null;
  const [self] = useState<SearchKeyOwner>(() => ({
    region: () => latest.current?.region() ?? null,
    focus: () => latest.current?.focus(),
    available: () => !!latest.current && latest.current.available?.() !== false,
  }));
  useEffect(() => {
    if (!live) return;
    searchTargets.add(self);
    searchListeners.forEach((notify) => notify());
    return () => {
      searchTargets.delete(self);
      searchListeners.forEach((notify) => notify());
      queueMicrotask(() => {
        if (!searchTargets.has(self)) latest.current = null;
      });
    };
  }, [self, live]);
  const bindingOwner = useSyncExternalStore(subscribeSearch, searchLeader, noSearchLeader);
  const [body, setBody] = useState<HTMLElement | null>(null);
  useEffect(() => setBody(document.body), []);
  useScopeKeys(
    bindingOwner === self
      ? [
          {
            hotkey: "/",
            label: "Search",
            says: "Search the focused region, then the region under the pointer, then the first live list.",
            callback: (event) => {
              if (
                (document.activeElement as HTMLElement | null)?.closest(
                  "input, textarea, select, [contenteditable=true]",
                )
              )
                return;
              const target = pickSearchTarget();
              if (!target) return;
              event.preventDefault();
              target.focus();
            },
            options: { preventDefault: false },
          },
        ]
      : [],
    body,
  );
}

/** Plain filter input + optional sort cycle for ListView (P-018: facet-pill search retired). */
function ListFilterBar<T, Sort extends string>({
  list,
  label,
}: {
  list: ListController<T, Sort>;
  label: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  useSearchKey({
    region: () => list.target,
    available: () => !!input.current,
    focus: () => {
      focusQuiet(input.current);
      input.current?.select();
    },
  });
  const keywords = list.state.search.keywords;
  const sorts = list.sorts;
  const cycleSort = () => {
    if (!sorts.length) return;
    const at = list.state.sort ? sorts.indexOf(list.state.sort) : -1;
    const next = at + 1 < sorts.length ? sorts[at + 1]! : "";
    list.setSort(next);
  };
  return (
    <div data-list-bar="" data-surface="artifact">
      <div data-list-search="" className="flex min-w-0 flex-1 items-center gap-1 px-1 py-0.5">
        <input
          ref={input}
          type="search"
          aria-label={`Search ${label}`}
          placeholder={`Search ${label.toLowerCase()}…`}
          value={keywords}
          onChange={(event) => list.setKeywords(event.target.value)}
          onBlur={() => list.flush()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              if (keywords) {
                event.preventDefault();
                list.clearSearch();
              } else {
                event.preventDefault();
                focusQuiet(list.target);
              }
            }
          }}
          className={`${inputRecipe()} dl-control min-w-[8ch] flex-1`}
        />
        {keywords ? (
          <Button
            kind="quiet"
            icon={X}
            label={`Clear ${label} filter`}
            onClick={() => {
              list.clearSearch();
              focusQuiet(input.current);
            }}
          />
        ) : null}
        {sorts.length > 0 ? (
          <Button
            kind="quiet"
            icon={ArrowDownWideNarrow}
            label={list.state.sort ? `Sorted by ${list.state.sort}; change sort` : `Sort ${label}`}
            pressed={Boolean(list.state.sort)}
            onClick={cycleSort}
          >
            {list.state.sort || undefined}
          </Button>
        ) : null}
        {list.collection.reading === "pending" && list.total ? (
          <OutcomeLine kind="busy" label="reading…" />
        ) : null}
      </div>
    </div>
  );
}

function ListStatus({ children, tone }: { children: ReactNode; tone?: Tone }) {
  return (
    <div className="dl-row" role="status" data-tone={tone} data-pending={tone ? undefined : ""}>
      <span className="dl-row-label">
        <span className="truncate">{children}</span>
      </span>
    </div>
  );
}

export type ListRowParts = Omit<
  Extract<RowProps, { as?: "div" }>,
  "id" | "role" | "cursor" | "selected" | "onClick" | "depth" | "expanded" | "onToggle" | "subject"
> & { subject?: never };

/** Higher priorities yield first; CSS reserves the title before sizing trailing facts. */
export function listColumns<K extends string>(
  columns: Record<K, { kind: "number" | "bar" | "mark"; priority: 0 | 1 | 2 }>,
) {
  return Object.fromEntries(
    Object.entries<{ kind: string; priority: number }>(columns).map(([key, column]) => [
      key,
      { "data-list-column": column.kind, "data-priority": column.priority },
    ]),
  ) as Record<K, { "data-list-column": string; "data-priority": number }>;
}

function pressSection(
  head: HTMLButtonElement,
  closed: boolean,
  toggle: () => void,
  scroller: HTMLElement | null,
) {
  const home = head.previousElementSibling as HTMLElement | null;
  if (!home) return;
  const stuck = Math.abs(head.getBoundingClientRect().top - home.getBoundingClientRect().top) > 1;
  if (!stuck || closed) toggle();
  if (stuck && scroller)
    requestAnimationFrame(() =>
      scroller.scrollTo({
        top:
          scroller.scrollTop + home.getBoundingClientRect().top - head.getBoundingClientRect().top,
        behavior: "smooth",
      }),
    );
}

export interface ListViewProps<T, Sort extends string = string> {
  list: ListController<T, Sort>;
  row: (item: T) => ListRowParts;
  "aria-label": string;
  empty: { message: string; exit: string };
  /** Omit when the surrounding `Scroll` (a pane body) already owns scrolling. */
  maxHeight?: string;
  columns?: { label: ReactNode; meta?: ReactNode };
  search?: "always";
  header?: ReactNode;
  /** Open state is the same data-owned `open` used for tree expansion. */
  detail?: (item: T) => ReactNode;
  sectionProps?: (
    section: ListController<T, Sort>["sections"][number],
  ) => Pick<
    HTMLAttributes<HTMLElement>,
    "onDragOver" | "onDrop" | "onDragEnter" | "onDragLeave" | "onContextMenu"
  > & { "data-dim"?: boolean; "data-tone"?: Tone };
}

export function ListView<T, Sort extends string = string>(props: ListViewProps<T, Sort>) {
  return props.maxHeight ? (
    <Scroll maxHeight={props.maxHeight} className="w-full">
      <ListRenderer {...props} />
    </Scroll>
  ) : (
    <ListRenderer {...props} />
  );
}

/** Small collections share rows, keys and sections without search chrome or virtualization. */
export function PlainList<T, Sort extends string = string>(props: ListViewProps<T, Sort>) {
  return <ListRenderer {...props} plain />;
}

function ListRenderer<T, Sort extends string>(props: ListViewProps<T, Sort> & { plain?: boolean }) {
  const { list, row, empty, maxHeight, detail } = props;
  const searching =
    !props.plain &&
    (props.search === "always" || list.total > 7 || list.filtering || !!list.state.sort);
  const [headroom, setHeadroom] = useState(0);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const owned = useScroller();
  const scroller = owned ?? (props.plain ? root : null);
  useLayoutEffect(() => {
    list.setTarget(root);
    return () => list.setTarget(null);
  }, [root, list.setTarget]);
  useLayoutEffect(() => {
    if (props.plain || !root || process.env.NODE_ENV === "production") return;
    assertScrollOwner(root, owned, `ListView "${props["aria-label"]}"`);
  }, [root, owned, props.plain]);
  useLayoutEffect(() => {
    if (!root || !scroller) return;
    const padding = scroller.style.scrollPaddingTop;
    const reservation = scroller.style.getPropertyValue("--list-headroom");
    const bar = root.querySelector<HTMLElement>(":scope > [data-list-bar]");
    const heads = root.querySelectorAll<HTMLElement>(":scope > section > [data-list-section-head]");
    const measure = () => {
      const search = bar?.offsetHeight ?? 0;
      const item = heads[0]?.offsetHeight ?? 0;
      const stack = scroller.clientHeight - search - heads.length * item >= item;
      const reserved = search + (stack ? heads.length : Math.min(1, heads.length)) * item;
      root.toggleAttribute("data-list-single", !stack);
      root.style.setProperty("--list-stack", stack ? "1" : "0");
      root.style.setProperty("--list-search-height", `${search}px`);
      for (const element of new Set([root, scroller]))
        element.style.setProperty("--list-headroom", `${reserved}px`);
      scroller.style.scrollPaddingTop = "var(--list-headroom)";
      setHeadroom(reserved);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    for (const element of [scroller, ...(bar ? [bar] : []), ...heads]) observer?.observe(element);
    return () => {
      observer?.disconnect();
      scroller.style.scrollPaddingTop = padding;
      scroller.style.setProperty("--list-headroom", reservation);
    };
  }, [root, scroller, list.sections, searching, list.collection.reading, props.header]);
  const request = `${list.collection.steer}:${list.revealRequest?.serial ?? 0}`;
  const served = useRef("0:0");
  const landed = useRef(0);
  useLayoutEffect(() => landRequest(list, landed));
  useLayoutEffect(() => {
    if (
      (!props.plain && list.total >= VIRTUAL_FROM) ||
      served.current === request ||
      !list.collection.cursor
    )
      return;
    const revealing = served.current.split(":")[1] !== request.split(":")[1];
    served.current = request;
    if (revealing) return;
    land(document.getElementById(list.collection.rowProps(list.collection.cursor).id));
  }, [request]);
  const label = props["aria-label"];
  const live = useRef(list);
  live.current = list;
  return (
    <div
      ref={setRoot}
      {...list.collection.listProps}
      role={list.tree ? "tree" : "listbox"}
      aria-label={label}
      tabIndex={0}
      aria-activedescendant={list.collection.inputProps["aria-activedescendant"]}
      onFocus={(event) => {
        if (event.target !== event.currentTarget || list.collection.cursor) return;
        if (!event.currentTarget.matches(":focus-visible")) return;
        const first = list.collection.visible[0];
        if (first) list.collection.setCursor(first.key);
      }}
      data-list-view=""
      className={`relative min-h-0 min-w-0 w-full${maxHeight ? "" : " shrink-0"}`}
    >
      <ScopeGestures
        gestures={[
          { pointer: "click", label: "select the row" },
          { pointer: "hover", label: "move the cursor" },
        ]}
      />
      <ButtonKind value="quiet">
        {props.header ? (
          <div data-list-bar="" data-surface="artifact">
            {props.header}
            {searching ? <ListFilterBar list={list} label={label} /> : null}
          </div>
        ) : searching ? (
          <ListFilterBar list={list} label={label} />
        ) : null}
      </ButtonKind>
      {props.columns ? (
        <div className="dl-row-colhead" role="presentation" data-tree-columns="">
          <span className="dl-row-colhead-label">{props.columns.label}</span>
          {props.columns.meta != null ? (
            <span className="dl-row-colhead-meta">{props.columns.meta}</span>
          ) : null}
        </div>
      ) : null}
      {!searching && list.collection.reading === "pending" && list.total ? (
        <div data-list-bar="">
          <OutcomeLine kind="busy" label="reading…" />
        </div>
      ) : null}
      {list.collection.reading === "failed" ? (
        <ListStatus tone="caution">{list.failure ?? "read failed"}</ListStatus>
      ) : list.collection.reading === "pending" && !list.total ? (
        <ListStatus>reading…</ListStatus>
      ) : null}
      {!list.total && list.collection.reading === "ready" ? (
        <EmptyState story="scope" exit={empty.exit}>
          {empty.message}
        </EmptyState>
      ) : list.total && !list.shown ? (
        <div role="status">
          <EmptyState story="filter" exit="Clear the search to see all rows">
            {`No matching ${label}`}
          </EmptyState>
        </div>
      ) : null}
      {list.sections.map((section, index) => (
        <section
          key={section.key}
          {...props.sectionProps?.(section)}
          data-list-section=""
          aria-label={section.label || label}
        >
          <span data-list-section-home="" aria-hidden />
          {section.label ? (
            <button
              type="button"
              data-list-section-head=""
              data-disclosure=""
              data-surface="artifact"
              aria-expanded={!section.closed}
              aria-disabled={!section.collapsible || undefined}
              onClick={(event) => {
                if (section.collapsible)
                  pressSection(
                    event.currentTarget,
                    section.closed,
                    () => list.toggleSection(section.key),
                    scroller,
                  );
              }}
              style={{
                top: `calc(var(--list-search-height, 0px) + var(--item-h) * ${index} * var(--list-stack, 1))`,
              }}
            >
              <ChevronRight aria-hidden />
              <span>{section.label}</span>
              <span className="face-mono">{section.count}</span>
              {section.edit ? <span className="face-mono">{section.edit} edit</span> : null}
              <span data-slot="rule" aria-hidden />
            </button>
          ) : null}
          {!section.closed ? (
            <SectionBody
              list={list}
              plain={props.plain}
              live={live}
              rows={section.rows}
              sectionKey={section.key}
              row={row}
              scroller={scroller}
              headroom={headroom}
              detail={detail}
              request={request}
              served={served}
              landed={landed}
            />
          ) : null}
        </section>
      ))}
    </div>
  );
}

type SectionBodyProps<T, Sort extends string> = {
  plain?: boolean;
  sectionKey: string;
  list: ListController<T, Sort>;
  live: RefObject<ListController<T, Sort>>;
  rows: readonly ListItem<T>[];
  row: (item: T) => ListRowParts;
  scroller: HTMLElement | null;
  headroom: number;
  detail?: (item: T) => ReactNode;
  request: string;
  served: RefObject<string>;
  landed: RefObject<number>;
};

function SectionBody<T, Sort extends string>(props: SectionBodyProps<T, Sort>) {
  if (!props.plain && props.list.total >= VIRTUAL_FROM) return <VirtualSectionBody {...props} />;
  return <PlainSectionBody {...props} />;
}

function PlainSectionBody<T, Sort extends string>(props: SectionBodyProps<T, Sort>) {
  return (
    <div data-list-body="" role="presentation">
      {props.rows.map((item) => (
        <ListItemView
          key={item.key}
          {...rowState(props.list, item)}
          live={props.live}
          item={item}
          row={props.row}
          detail={props.detail}
        />
      ))}
    </div>
  );
}

function rowState<T, Sort extends string>(list: ListController<T, Sort>, item: ListItem<T>) {
  const behavior = list.collection.rowProps(item.key);
  return {
    cursor: behavior.cursor,
    selected: behavior.selected,
    expanded: list.state.open.includes(item.key),
    filtering: list.filtering,
    tree: list.tree,
    stage: list.stageOf?.(item.item),
    refusal: list.refusalOf?.(item.item),
  };
}

type ListItemViewProps<T, Sort extends string> = Pick<
  SectionBodyProps<T, Sort>,
  "live" | "row" | "detail"
> &
  ReturnType<typeof rowState<T, Sort>> & { item: ListItem<T> };

function ListItemViewInner<T, Sort extends string>({
  live,
  item,
  row,
  detail,
  cursor,
  selected,
  expanded,
  filtering,
  tree,
  stage,
  refusal,
}: ListItemViewProps<T, Sort>) {
  const parts = row(item.item);
  const content = detail?.(item.item);
  const { id } = live.current.collection.rowProps(item.key);
  return (
    <>
      <Row
        {...parts}
        subject={item.subject}
        revit={parts.revit ?? item.revit}
        uniqueIds={parts.uniqueIds ?? item.uniqueIds}
        damage={parts.damage ?? item.damage}
        id={id}
        data-key={item.key}
        cursor={cursor}
        selected={selected}
        onClick={(event) => {
          const target = event.target as Element;
          if (
            !event.currentTarget.contains(target) ||
            target.closest(
              "button, a, input, select, textarea, [role=button], [contenteditable=true]",
            )
          )
            return;
          live.current.collection.rowProps(item.key).onClick(event);
        }}
        onMouseMove={() => {
          live.current.collection.rowProps(item.key).onMouseMove();
          parts.onMouseMove?.();
        }}
        role={tree ? "treeitem" : "option"}
        stage={stage ?? parts.stage}
        refusal={refusal ?? parts.refusal}
        depth={tree ? item.depth : content != null ? 0 : undefined}
        expanded={item.branch ? expanded || filtering : content != null ? expanded : undefined}
        onToggle={() => live.current.toggleOpen(item.key)}
        actions={
          content != null ? (
            <>
              {parts.actions}
              <Button
                label={`${expanded ? "Close" : "Open"} details`}
                icon={expanded ? ChevronUp : ChevronDown}
                onClick={() => live.current.toggleOpen(item.key)}
              />
            </>
          ) : (
            parts.actions
          )
        }
      />
      {expanded && content != null ? <div data-list-detail="">{content}</div> : null}
    </>
  );
}

/** Stable row/detail callbacks let cursor and selection redraw only the rows they changed. */
const ListItemView = memo(
  ListItemViewInner,
  (a, b) =>
    a.item.key === b.item.key &&
    a.item.item === b.item.item &&
    a.item.depth === b.item.depth &&
    a.item.branch === b.item.branch &&
    a.item.subject?.doc === b.item.subject?.doc &&
    a.item.subject?.key === b.item.subject?.key &&
    a.item.revit?.join(",") === b.item.revit?.join(",") &&
    a.item.uniqueIds?.join(",") === b.item.uniqueIds?.join(",") &&
    a.item.damage === b.item.damage &&
    a.row === b.row &&
    a.detail === b.detail &&
    a.cursor === b.cursor &&
    a.selected === b.selected &&
    a.expanded === b.expanded &&
    a.filtering === b.filtering &&
    a.tree === b.tree &&
    a.stage === b.stage &&
    a.refusal === b.refusal,
) as typeof ListItemViewInner;

function VirtualSectionBody<T, Sort extends string>(props: SectionBodyProps<T, Sort>) {
  const { list, live, rows, row, scroller, headroom, detail, request, served, landed } = props;
  const body = useRef<HTMLDivElement>(null);
  const [margin, setMargin] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = body.current;
    if (!element || !scroller) return;
    const measure = () => {
      setMargin(
        element.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top -
          scroller.clientTop +
          scroller.scrollTop,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    scroller
      .querySelectorAll("[data-list-body], [data-list-bar], [data-list-section-head]")
      .forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, [scroller, list.sections.length, list.state.closed, rows.length]);
  const estimate = useRowHeight();
  const previous = useRef<ReturnType<typeof useVirtualizer<HTMLElement, Element>> | null>(null);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller,
    estimateSize: () => estimate,
    getItemKey: (index) => rows[index]!.key,
    overscan: overscanRows(previous.current, scroller, rows.length, estimate),
    scrollMargin: margin ?? 0,
    scrollPaddingStart: headroom,
  });
  previous.current = virtual;
  const entries = virtual.getVirtualItems();
  useLayoutEffect(() => landRequest(list, landed));
  const requestedKey = list.collection.cursor;
  const cursorIndex = rows.findIndex((item) => item.key === requestedKey);
  useLayoutEffect(() => {
    if (cursorIndex < 0 || !scroller || margin === null || served.current === request) return;
    served.current = request;
    virtual.scrollToIndex(cursorIndex, { align: "auto" });
  }, [request, cursorIndex, margin === null, scroller]);
  return (
    <div
      ref={body}
      data-list-body=""
      role="presentation"
      className="relative w-full shrink-0"
      style={{ height: virtual.getTotalSize() }}
    >
      {entries.map((entry) => {
        const item = rows[entry.index]!;
        return (
          <div
            key={entry.key}
            ref={virtual.measureElement}
            data-index={entry.index}
            role="presentation"
            className="absolute top-0 left-0 w-full"
            style={{ transform: `translateY(${entry.start - (margin ?? 0)}px)` }}
          >
            <ListItemView
              {...rowState(list, item)}
              live={live}
              item={item}
              row={row}
              detail={detail}
            />
          </div>
        );
      })}
    </div>
  );
}

function landRequest<T, Sort extends string>(
  list: ListController<T, Sort>,
  landed: RefObject<number>,
) {
  const request = list.revealRequest;
  if (!request || landed.current === request.serial) return;
  const el = document.getElementById(list.collection.rowProps(request.key).id);
  if (!el) return;
  landed.current = request.serial;
  land(el);
}
