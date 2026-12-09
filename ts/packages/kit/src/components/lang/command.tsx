import { Command as Cmdk } from "cmdk";
import { useEffect, useRef, useState, type ReactNode } from "react";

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
  value: string;
  keywords?: readonly string[];
  note?: boolean;
};

export interface CommandGroup<T extends CommandItem = CommandItem> {
  key: string;
  label: string;
  count?: false;
  items: readonly T[];
}

export interface CommandProps<T extends CommandItem> {
  label: string;
  placeholder?: string;
  groups: readonly CommandGroup<T>[];
  onPick: (item: T) => void;
  onEscape?: () => void;
  onTab?: (back: boolean) => boolean | void;
  onActiveChange?: (item: T | null) => void;
  empty: ReactNode;
  query?: string;
  onQueryChange?: (query: string) => void;
  initialQuery?: string;
  searchable?: boolean;
  autoFocus?: boolean;
  owner?: HTMLElement | null;
  maxHeight?: string;
  header?: ReactNode;
  footer?: ReactNode;
  detail?: (item: T) => ReactNode;
}

const rowPropsOf = (item: CommandItem): RowFace => ({
  lead: item.lead,
  label: item.label,
  aside: item.aside,
  sub: item.sub,
  lines: item.lines,
  meta: item.meta,
  actions: item.actions,
  persistentActions: item.persistentActions,
  title: item.title,
  revit: item.revit,
  uniqueIds: item.uniqueIds,
});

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

  // External input/textarea owns typing, forwards navigation keys, and mirrors aria-activedescendant.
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
      } else if (event.key === "Tab" && latest.current.onTab?.(event.shiftKey)) {
        event.preventDefault();
      }
    };
    owner.addEventListener("keydown", onKeyDown);

    const list = rootRef.current?.querySelector("[cmdk-list]");
    const mirror = () => {
      const activeId = list?.getAttribute("aria-activedescendant");
      if (list && activeId) {
        owner.setAttribute("aria-controls", list.id);
        owner.setAttribute("aria-activedescendant", activeId);
      } else {
        owner.removeAttribute("aria-controls");
        owner.removeAttribute("aria-activedescendant");
      }
    };
    mirror();
    const watch = list ? new MutationObserver(mirror) : null;
    if (list)
      watch?.observe(list, { attributes: true, attributeFilter: ["aria-activedescendant", "id"] });
    return () => {
      owner.removeEventListener("keydown", onKeyDown);
      watch?.disconnect();
      owner.removeAttribute("aria-controls");
      owner.removeAttribute("aria-activedescendant");
    };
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
        } else if (event.key === "Tab" && onTab?.(event.shiftKey)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      {header}
      {searchable && !owner && (
        <Cmdk.Input
          ref={inputRef}
          data-control-frame=""
          className={inputRecipe()}
          placeholder={placeholder}
          {...(ranked
            ? { value: query ?? "", onValueChange: onQueryChange }
            : controlledFilter
              ? { value: localQuery, onValueChange: setLocalQuery }
              : {})}
        />
      )}
      <Scroll maxHeight={maxHeight}>
        <Cmdk.List label={label}>
          <Cmdk.Empty>{empty}</Cmdk.Empty>
          {groups.map((group) =>
            group.items.length === 0 ? null : (
              <Cmdk.Group
                key={group.key}
                value={group.key}
                heading={
                  <RowGroupHead
                    label={group.label}
                    count={ranked && group.count !== false ? group.items.length : undefined}
                  />
                }
              >
                {group.items.map((item) =>
                  item.note ? (
                    <Row key={item.value} {...rowPropsOf(item)} />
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
                        {...rowPropsOf(item)}
                        refusal={item.refusal}
                        selected={item.selected}
                        active={item.active}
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
    </Cmdk>
  );
}
