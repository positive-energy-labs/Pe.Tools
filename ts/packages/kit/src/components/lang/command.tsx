/**
 * The one command list: a search field over grouped rows, on `cmdk`. Who owns the query picks the
 * mode. Pass `query` + `onQueryChange` and the caller ranks and caps each group itself (One Find's
 * Commands, Views, Families, Elements); omit them and `cmdk` filters the given rows by label value
 * and `keywords` (the simple picker). Arrows move the cursor, Enter picks, Escape calls `onEscape`.
 */
import { Command as Cmdk } from "cmdk";
import { useState, type ReactNode } from "react";

import { inputRecipe } from "./input";
import { Row, RowGroupHead, type RowProps } from "./row";
import { Scroll } from "./scroll";

import "./lang.css";

type RowFace = Pick<
  Extract<RowProps, { as?: "div" }>,
  "lead" | "label" | "aside" | "meta" | "refusal"
>;

export type CommandItem = RowFace & {
  /** Unique across all groups: the cursor and the pick key on it. */
  value: string;
  /** Extra words the built-in filter matches (ignored when the caller ranks). */
  keywords?: readonly string[];
};

export interface CommandGroup<T extends CommandItem = CommandItem> {
  key: string;
  /** Blank draws a plain separator. */
  label: string;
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
  /** What an empty list says; pass a labelled `EmptyState`. */
  empty: ReactNode;
  /** Caller-owned query: rows arrive ranked and capped, and the list does not filter. */
  query?: string;
  onQueryChange?: (query: string) => void;
}

export function Command<T extends CommandItem>({
  label,
  placeholder,
  groups,
  onPick,
  onEscape,
  empty,
  query,
  onQueryChange,
}: CommandProps<T>) {
  const ranked = onQueryChange !== undefined;
  const [cursor, setCursor] = useState("");
  // Ranked rows replace each other under the cursor; keep it on a live pickable row (the first) so
  // Enter never picks a row that left. Filtered mode leaves this to cmdk, which sees the filtered set.
  const values = groups.flatMap((group) =>
    group.items.filter((item) => item.refusal == null).map((item) => item.value),
  );
  const active = ranked && !values.includes(cursor) ? (values[0] ?? "") : cursor;
  return (
    <Cmdk
      label={label}
      shouldFilter={!ranked}
      value={active}
      onValueChange={setCursor}
      loop
      className="flex min-w-0 flex-col gap-1"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !onEscape) return;
        event.preventDefault();
        event.stopPropagation();
        onEscape();
      }}
    >
      <Cmdk.Input
        className={`${inputRecipe()} dl-control`}
        placeholder={placeholder}
        {...(ranked ? { value: query ?? "", onValueChange: onQueryChange } : {})}
      />
      {/* `Scroll` owns overflow (kit census N8); cmdk scrolls the cursor into view through it. */}
      <Scroll maxHeight="calc(var(--item-h) * 12)">
        <Cmdk.List>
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
                    count={ranked ? group.items.length : undefined}
                  />
                }
              >
                {group.items.map((item) => (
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
                      meta={item.meta}
                      refusal={item.refusal}
                      cursor={item.value === active}
                    />
                  </Cmdk.Item>
                ))}
              </Cmdk.Group>
            ),
          )}
        </Cmdk.List>
      </Scroll>
    </Cmdk>
  );
}
