/**
 * The one command list: a search field over grouped rows, on `cmdk`. Who owns the query picks the
 * mode. Pass `query` + `onQueryChange` and the caller ranks and caps each group itself (One Find's
 * Commands, Views, Families, Elements); omit them and `cmdk` filters the given rows by label value
 * and `keywords` (the simple picker). Arrows move the cursor, Enter picks, Escape calls `onEscape`.
 */
import { Command as Cmdk, useCommandState } from "cmdk";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import { inputRecipe } from "./input";
import { Row, RowGroupHead, type RowProps } from "./row";
import { Scroll } from "./scroll";

import "./lang.css";

type RowFace = Pick<
  Extract<RowProps, { as?: "div" }>,
  | "lead"
  | "label"
  | "aside"
  | "sub"
  | "lines"
  | "meta"
  | "refusal"
  | "selected"
  | "active"
  | "actions"
  | "persistentActions"
  | "title"
  | "revit"
  | "uniqueIds"
>;

export type CommandItem = RowFace & {
  /** Unique across all groups: the cursor and the pick key on it. */
  value: string;
  /** Extra words the built-in filter matches (ignored when the caller ranks). */
  keywords?: readonly string[];
  /** Non-selectable informational row (never cursored or picked, so embedded buttons stay live). */
  note?: boolean;
};

export interface CommandGroup<T extends CommandItem = CommandItem> {
  key: string;
  /** Blank draws a plain separator. */
  label: string;
  /** Pass `false` to omit the ranked count beside the group head. */
  count?: false;
  items: readonly T[];
}

export interface CommandProps<T extends CommandItem> {
  /** Names the list for assistive tech. */
  label: string;
  placeholder?: string;
  groups: readonly CommandGroup<T>[];
  onPick: (item: T) => void;
  /** Escape: the host dismisses and returns focus where it came from. */
  onEscape?: () => void;
  /** Tab inside the command list; return true when handled. */
  onTab?: (back: boolean) => boolean | void;
  /** Fires whenever the active pickable row changes (e.g. hover/preview sync). */
  onActiveChange?: (item: T | null) => void;
  /** What an empty list says; pass a labelled `EmptyState` or text. */
  empty: ReactNode;
  /** Caller-owned query: rows arrive ranked and capped, and the list does not filter. */
  query?: string;
  onQueryChange?: (query: string) => void;
  /** Initial search text in filtered mode (e.g. a printable key that opened a cell editor). */
  initialQuery?: string;
  /** False hides the search field for short menus; arrows/Enter/Escape still work on the list. */
  searchable?: boolean;
  /** Focus the search field (or list when unsearchable) on mount. */
  autoFocus?: boolean;
  /** External input/textarea that keeps focus and forwards Arrow/Enter/Escape/Tab keys. */
  owner?: HTMLElement | null;
  /** Override the scroll region max-height. */
  maxHeight?: string;
  /** Optional chrome above or below the scrollable list. */
  header?: ReactNode;
  footer?: ReactNode;
  /** Optional explanation line for the currently active row. */
  detail?: (item: T) => ReactNode;
}

export function Command<T extends CommandItem>({
  label,
  placeholder,
  groups,
  onPick,
  onEscape,
  onTab,
  onActiveChange,
  empty,
  query,
  onQueryChange,
  initialQuery,
  searchable = true,
  autoFocus,
  owner,
  maxHeight = "calc(var(--item-h) * 12)",
  header,
  footer,
  detail,
}: CommandProps<T>) {
  const ranked = onQueryChange !== undefined || owner !== undefined;
  const [cursor, setCursor] = useState("");
  const [localQuery, setLocalQuery] = useState(initialQuery ?? "");
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const pickable = groups.flatMap((group) =>
    group.items.filter((item) => !item.note && item.refusal == null),
  );
  const values = pickable.map((item) => item.value);
  const active = ranked && !values.includes(cursor) ? (values[0] ?? "") : cursor;
  const activeItem = pickable.find((item) => item.value === active) ?? null;

  const latest = useRef({ activeItem, onPick, onEscape, onTab });
  latest.current = { activeItem, onPick, onEscape, onTab };

  useEffect(() => {
    onActiveChange?.(activeItem);
  }, [activeItem, onActiveChange]);

  useEffect(() => {
    if (!autoFocus || owner) return;
    if (searchable) inputRef.current?.focus({ preventScroll: true });
    else rootRef.current?.focus({ preventScroll: true });
  }, [autoFocus, owner, searchable]);

  // External input/textarea owns typing and forwards list navigation keys here.
  useEffect(() => {
    if (!owner) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        rootRef.current?.dispatchEvent(
          new KeyboardEvent("keydown", { key: event.key, bubbles: true, cancelable: true }),
        );
      } else if (
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        latest.current.activeItem
      ) {
        event.preventDefault();
        latest.current.onPick(latest.current.activeItem);
      } else if (event.key === "Escape" && latest.current.onEscape) {
        event.preventDefault();
        latest.current.onEscape();
      } else if (event.key === "Tab" && latest.current.onTab) {
        if (latest.current.onTab(event.shiftKey)) event.preventDefault();
      }
    };
    owner.addEventListener("keydown", onKeyDown);
    return () => owner.removeEventListener("keydown", onKeyDown);
  }, [owner]);

  const detailNode = activeItem && detail ? detail(activeItem) : null;
  const controlledFilter = !ranked && initialQuery !== undefined;

  return (
    <Cmdk
      ref={rootRef}
      label={label}
      shouldFilter={!ranked}
      value={active}
      onValueChange={setCursor}
      loop
      className="flex min-w-0 flex-col gap-1"
      onKeyDown={(event) => {
        if (event.key === "Escape" && onEscape) {
          event.preventDefault();
          event.stopPropagation();
          onEscape();
        } else if (event.key === "Tab" && onTab) {
          if (onTab(event.shiftKey)) {
            event.preventDefault();
            event.stopPropagation();
          }
        }
      }}
    >
      {header}
      {searchable && !owner && (
        <Cmdk.Input
          ref={inputRef}
          className={`${inputRecipe()} dl-control`}
          placeholder={placeholder}
          {...(ranked
            ? { value: query ?? "", onValueChange: onQueryChange }
            : controlledFilter
              ? { value: localQuery, onValueChange: setLocalQuery }
              : {})}
        />
      )}
      {/* `Scroll` owns overflow (kit census N8); cmdk scrolls the cursor into view through it. */}
      <Scroll maxHeight={maxHeight}>
        <Cmdk.List ref={listRef}>
          <Cmdk.Empty>{empty}</Cmdk.Empty>
          {groups.map((group) =>
            group.items.length === 0 ? null : (
              <Cmdk.Group
                key={group.key}
                value={group.key}
                // The filter hides rows the caller cannot count; only ranked groups say a count.
                heading={
                  <RowGroupHead
                    label={group.label}
                    count={ranked && group.count !== false ? group.items.length : undefined}
                  />
                }
              >
                {group.items.map((item) =>
                  item.note ? (
                    <Row
                      key={item.value}
                      lead={item.lead}
                      label={item.label}
                      aside={item.aside}
                      sub={item.sub}
                      lines={item.lines}
                      meta={item.meta}
                      actions={item.actions}
                      persistentActions={item.persistentActions}
                      title={item.title}
                      revit={item.revit}
                      uniqueIds={item.uniqueIds}
                    />
                  ) : (
                    <Cmdk.Item
                      key={item.value}
                      value={item.value}
                      keywords={
                        typeof item.label === "string"
                          ? [item.label, ...(item.keywords ?? [])]
                          : item.keywords?.slice()
                      }
                      disabled={item.refusal != null}
                      onSelect={() => onPick(item)}
                    >
                      <Row
                        lead={item.lead}
                        label={item.label}
                        aside={item.aside}
                        sub={item.sub}
                        lines={item.lines}
                        meta={item.meta}
                        refusal={item.refusal}
                        selected={item.selected}
                        active={item.active}
                        actions={item.actions}
                        persistentActions={item.persistentActions}
                        title={item.title}
                        revit={item.revit}
                        uniqueIds={item.uniqueIds}
                        cursor={item.value === active}
                      />
                    </Cmdk.Item>
                  ),
                )}
              </Cmdk.Group>
            ),
          )}
        </Cmdk.List>
      </Scroll>
      {detailNode && <div className="hairline-t px-2 py-1 t-small text-ink-2">{detailNode}</div>}
      {footer && <div className="hairline-t px-1 pt-1">{footer}</div>}
      <ActiveDescendantSync
        rootRef={rootRef}
        inputRef={inputRef}
        listRef={listRef}
        active={active}
        groups={groups}
      />
    </Cmdk>
  );
}

/**
 * Keep `aria-activedescendant` pinned to the single live visible selected option DOM ID.
 * `cmdk` only updates `selectedItemId` on internal `setState("value")` transitions, leaving it
 * null on initial mount, controlled ranked-prop changes, and sole-result arrows (D-B2-1).
 */
function ActiveDescendantSync({
  rootRef,
  inputRef,
  listRef,
  active,
  groups,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  active: string;
  groups: readonly CommandGroup[];
}) {
  const value = useCommandState((state) => state.value);
  const search = useCommandState((state) => state.search);
  const selectedItemId = useCommandState((state) => state.selectedItemId);
  const count = useCommandState((state) => state.filtered.count);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const selected = Array.from(
      root.querySelectorAll<HTMLElement>('[cmdk-item][aria-selected="true"]'),
    ).find(
      (el) =>
        el.getAttribute("aria-disabled") !== "true" && !el.closest("[hidden]") && el.id.length > 0,
    );
    const id = selected?.id;
    for (const target of [inputRef.current, listRef.current]) {
      if (!target) continue;
      if (id) target.setAttribute("aria-activedescendant", id);
      else target.removeAttribute("aria-activedescendant");
    }
  }, [rootRef, inputRef, listRef, active, groups, value, search, selectedItemId, count]);
  return null;
}
