/**
 * THE QUERY WORKBENCH — the query box's picker, opened from a button instead of a caret. It
 * writes the same `state.query` / `state.sorts` the box reads, in the same grammar (`clauseText`),
 * so a condition built here is a chip in the box and the reverse. One derivation of what a table
 * can do (`queryCapabilities`) feeds the box, this panel and every column header.
 *
 * `QueryWorkbench` is the table's Filters button (hover, click or keyboard); `ColumnMenu` is a
 * header's button over the same panel, fixed to its own field.
 */
import { createContext, useContext, useState, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, Funnel, ListFilter } from "lucide-react";

import { cn } from "../../lib/utils";
import { Button } from "../lang/button";
import { NarrowChip } from "../lang/chip";
import { Command, type CommandGroup, type CommandItem } from "../lang/command";
import { HoverCard, HoverCardTrigger } from "../lang/hover-card";
import { Popover, PopoverContent, PopoverTrigger } from "../lang/popover";
import { resolveStateColumn } from "./master-table-columns";
import type { Column, QueryVocabulary, TableState } from "./model";
import { chipOf, fieldSaid } from "./query";
import { hasQueryFilter, restoreQueryFilters, setQueryFilter } from "./query-filters";
import { SortMark } from "./sort-mark";
import {
  QUERY_OPS,
  clauseText,
  conditionValues,
  parseConditionNumber,
  queryWords,
  readClause,
  visibleRows,
  type QueryOp,
} from "./view";

/** What a table can be asked, derived once from its resolved columns and the rows in scope. */
export function queryCapabilities<Row>(
  rows: readonly Row[],
  columns: readonly Column<Row>[],
  state: TableState,
): QueryVocabulary {
  const scope = (query: string) => visibleRows(rows, columns, { ...state, query });
  const resolved = columns.map(resolveStateColumn);
  return {
    fields: resolved.map((column) => ({
      label: column.label,
      kind: column.condition?.kind,
      sort: column.sort ? column.key : undefined,
      enumerated: Boolean(column.condition?.values?.length),
      title: column.title,
    })),
    rules: [],
    count: (query) => scope(query).length,
    values: (label, query) => {
      const condition = resolved.find((column) => column.label === label)?.condition;
      return condition ? conditionValues(scope(query), condition) : [];
    },
  };
}

interface QueryControl {
  vocabulary: QueryVocabulary;
  state: TableState;
  onStateChange: (state: TableState) => void;
}

/** The frame's capabilities and state, for the headers under it. Absent outside a TableFrame. */
export const ColumnQuery = createContext<QueryControl | null>(null);

/** One row on any rung. A final row carries `take`; a row without it advances the ladder. */
interface Item {
  key: string;
  label: string;
  hint: string;
  description?: string;
  group?: string;
  field?: string;
  op?: QueryOp;
  take?: () => void;
}

const join = (...words: string[]) => words.filter(Boolean).join(" ");
const rowsSaid = (count: number) => `${count} row${count === 1 ? "" : "s"}`;

const withoutOne = (words: string[], word: string) => {
  const at = words.indexOf(word);
  return at < 0 ? words : words.filter((_, index) => index !== at);
};

/** NOT is logical polarity on a positive op; only `~` and `=` have a negative (`!~`, `!=`).
 * Comparisons ignore it. Returns the op and `!` as the grammar writes them. */
const wire = (op: QueryOp, negated: boolean): [QueryOp, boolean] =>
  !negated ? [op, false] : op === "~" ? [op, true] : op === "=" ? ["!=", false] : [op, false];

/** A written clause as polarity + positive op, so editing `!=` or `!~` shows the stage it means. */
const unwire = (op: QueryOp, not: boolean): [QueryOp, boolean] =>
  op === "!=" ? ["=", !not] : [op, not];

const fieldOf = (word: string, label: string) => {
  const clause = readClause(word);
  return clause.kind === "field" && clause.label.toLowerCase() === label.toLowerCase();
};

/** Field → operator → value as three collection levels; a header starts on its operator rung. */
function QueryPicker({
  vocabulary,
  state,
  onStateChange,
  only,
  onCommit,
  onClose,
}: QueryControl & {
  only?: string;
  /** A final action landed (value, empty, sort, clear): the host dismisses. */
  onCommit: () => void;
  /** Escape with nothing left to clear or walk back. */
  onClose: () => void;
}) {
  const [not, setNot] = useState(false);
  // A chip being edited opens on its value rung; it stays in the query until replaced.
  const [edit, setEdit] = useState<{ label: string; op: QueryOp; editing: string }>();
  const [path, setPath] = useState<Item[]>([]);
  const [query, setQuery] = useState("");
  const write = (nextQuery: string) => onStateChange({ ...state, query: nextQuery });
  const done = () => {
    setNot(false);
    setEdit(undefined);
    setPath([]);
    setQuery("");
    onCommit();
  };
  const words = queryWords(state.query);
  const commit = (label: string, op: QueryOp, value: string) => {
    const [wop, negated] = wire(op, not);
    const kept = edit === undefined ? words : withoutOne(words, edit.editing);
    write(join(...kept, clauseText(negated, label, wop, value)));
    done();
  };
  const scoped = only ? words.filter((word) => fieldOf(word, only)) : words;
  const onlySort = only ? vocabulary.fields.find((each) => each.label === only)?.sort : undefined;
  const sorts = only ? state.sorts.filter((sort) => sort.key === onlySort) : state.sorts;
  const fieldNamed = (label: string | undefined) =>
    vocabulary.fields.find((each) => each.label === label);
  /** The condition under construction: the last op pick, or the chip being edited. */
  const target = (path: readonly Item[]) => {
    const last = path.at(-1);
    return last?.op ? { label: last.field!, op: last.op } : edit;
  };

  const fieldItems = (): Item[] => [
    ...(!not
      ? (vocabulary.filters ?? []).map((filter) => {
          const active = hasQueryFilter(state.query, filter);
          const next = setQueryFilter(state.query, filter, !active);
          return {
            key: `filter:${filter.clause}`,
            label: filter.label,
            hint: `${active ? "on" : "off"}${filter.default ? " · default" : ""} · ${rowsSaid(vocabulary.count(setQueryFilter(state.query, filter, true)))}`,
            description: `${filter.description} Condition: ${filter.clause}. Select to ${active ? "remove" : "apply"}.`,
            group: "Named filters",
            take: () => {
              write(next);
              done();
            },
          };
        })
      : []),
    ...vocabulary.fields
      .filter((each) => each.kind || each.sort)
      .map((each) => ({
        key: each.label,
        label: each.label,
        hint: fieldSaid(each),
        field: each.label,
        group: vocabulary.filters?.length ? "Fields" : undefined,
      })),
    // A route's rule words are part of the same query: one pick writes the word (`!` if negated).
    ...vocabulary.rules
      .filter((rule) => not || !vocabulary.filters?.some((filter) => filter.clause === rule.word))
      .map((rule) => {
        const word = `${not ? "!" : ""}${rule.word}`;
        return {
          key: `rule:${rule.word}`,
          label: word,
          hint: `${rule.label} · ${rowsSaid(vocabulary.count(join(state.query, word)))}`,
          group: vocabulary.filters?.length ? "Rules" : undefined,
          take: () => {
            write(join(state.query, word));
            done();
          },
        };
      }),
  ];
  const opItems = (path: readonly Item[]): Item[] => {
    const field = fieldNamed(path[0]?.field ?? only);
    if (!field) return [];
    // A declared vocabulary skips the operator rung: its values come first with `is` implied, then
    // the empty tests, then sorts (ledger round 2, binary opposites behind negation).
    const enumerated = field.enumerated && field.kind;
    return [
      ...(enumerated
        ? valueItems([{ key: "=", label: "", hint: "", field: field.label, op: "=" }])
        : []),
      ...(field.kind ? QUERY_OPS[field.kind] : [])
        .filter(([op, empty]) => op !== "!=" && (!enumerated || empty))
        .map(([op, empty, said]) => {
          const flips = not && (op === "~" || op === "=");
          const label = !flips
            ? said
            : op === "~"
              ? "does not contain"
              : empty
                ? "is not empty"
                : said === "="
                  ? "≠"
                  : "is not";
          return {
            key: `${op}${empty}`,
            label,
            hint: "",
            group: enumerated ? "other" : undefined,
            field: field.label,
            op,
            take: empty ? () => commit(field.label, op, "") : undefined,
          };
        }),
      ...(field.sort
        ? (["asc", "desc"] as const).map((dir) => ({
            key: `sort:${dir}`,
            label: dir === "asc" ? "sort ↑" : "sort ↓",
            hint: `priority ${state.sorts.filter((each) => each.key !== field.sort).length + 1}`,
            group: enumerated ? "other" : undefined,
            take: () => {
              onStateChange({
                ...state,
                sorts: [
                  ...state.sorts.filter((each) => each.key !== field.sort),
                  { key: field.sort!, dir },
                ],
              });
              done();
            },
          }))
        : []),
    ];
  };
  const valueItems = (path: readonly Item[]): Item[] => {
    const at = target(path);
    if (!at) return [];
    return vocabulary.values(at.label, state.query).map((each) => ({
      key: each.value,
      label: each.label ?? each.value,
      hint: rowsSaid(each.count),
      take: () => commit(at.label, at.op, each.value),
    }));
  };
  const valid = (atPath: readonly Item[], text: string) => {
    const kind = fieldNamed(target(atPath)?.label)?.kind;
    return text.trim() !== "" && (kind === "text" || parseConditionNumber(text) != null);
  };
  const level = edit ? 2 : only ? (path.length === 0 ? 1 : 2) : Math.min(2, path.length);
  const currentItems = level === 0 ? fieldItems() : level === 1 ? opItems(path) : valueItems(path);
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? currentItems.filter((item) =>
        `${item.label} ${item.description ?? ""} ${item.hint}`.toLowerCase().includes(needle),
      )
    : currentItems;
  type PickRow = CommandItem & { item?: Item; createText?: string };
  const groups = ((): CommandGroup<PickRow>[] => {
    const byGroup = new Map<string, PickRow[]>();
    for (const item of filtered) {
      const group = item.group ?? "";
      byGroup.set(group, [
        ...(byGroup.get(group) ?? []),
        { value: item.key, label: item.label, meta: item.hint, item },
      ]);
    }
    const list: CommandGroup<PickRow>[] = [...byGroup].map(([group, items]) => ({
      key: group || "items",
      label: group,
      count: false,
      items,
    }));
    if (level === 2 && query.trim()) {
      const text = query.trim();
      const ok = valid(path, text);
      if (!filtered.some((item) => item.label.toLowerCase() === needle)) {
        list.push({
          key: "typed",
          label: "",
          count: false,
          items: [
            {
              value: `__create__:${text}`,
              label: ok ? `use “${text}”` : `“${text}” is not a number`,
              refusal: ok ? undefined : `“${text}” is not a number`,
              createText: ok ? text : undefined,
            },
          ],
        });
      }
    }
    return list;
  })();
  const currentOp = level === 2 ? target(path)?.op : undefined;
  const currentField = fieldNamed(level === 1 ? (path[0]?.field ?? only) : target(path)?.label);
  const canBack = Boolean(edit || path.length > 0);
  const stepBack = () => {
    setQuery("");
    if (edit) {
      setEdit(undefined);
      return;
    }
    if (path.length > 0) setPath((prev) => prev.slice(0, -1));
    else onClose();
  };

  return (
    <Command<PickRow>
      label={only ? `${only} filter and sort` : "filter workbench"}
      placeholder="search or type a value"
      autoFocus
      maxHeight="14rem"
      query={query}
      onQueryChange={setQuery}
      header={
        <div className="flex items-center justify-between gap-1 px-0.5">
          {canBack ? (
            <Button kind="quiet" icon={ChevronLeft} label="Back" onClick={stepBack}>
              {edit?.label ?? path.at(-1)?.label ?? "Back"}
            </Button>
          ) : (
            <span />
          )}
          {(level < 2 || currentOp === "~" || currentOp === "=") && (
            <Button label="negate" pressed={not} onClick={() => setNot(!not)}>
              not
            </Button>
          )}
        </div>
      }
      groups={groups}
      empty={currentItems.length === 0 ? "nothing to pick" : "no match"}
      detail={vocabulary.filters?.length ? (row) => row.item?.description : undefined}
      onEscape={stepBack}
      onPick={(row) => {
        if (row.createText) {
          const createText = row.createText;
          const at = target(path);
          if (!at) return;
          const known = valueItems(path).find(
            (item) => item.label.toLowerCase() === createText.toLowerCase(),
          );
          commit(at.label, at.op, known?.key ?? createText);
          return;
        }
        const item = row.item;
        if (!item) return;
        if (item.take) {
          item.take();
          return;
        }
        setPath((prev) => [...prev, item]);
        setQuery("");
      }}
      footer={
        <div className="flex flex-col gap-1 pb-1">
          {!only &&
            level === 0 &&
            vocabulary.filters?.some(
              (filter) => filter.default && !hasQueryFilter(state.query, filter),
            ) && (
              <Button
                label="Restore default filters"
                onClick={() => {
                  write(restoreQueryFilters(state.query, vocabulary.filters!));
                  done();
                }}
              >
                Restore defaults
              </Button>
            )}
          {level === 2 && currentField?.kind === "number" && (
            <p className="t-small text-ink-2">
              A number: pick a suggestion, or type one and press Enter.
            </p>
          )}
          {(scoped.length > 0 || sorts.length > 0) && (
            <div
              className={cn(
                "flex flex-col gap-1",
                level === 2 && currentField?.kind === "number" && "pt-1 hairline-t",
              )}
            >
              <div className="flex flex-wrap items-center gap-1">
                {scoped.map((word) => {
                  const clause = readClause(word);
                  const chip = chipOf(clause, vocabulary);
                  const rest = join(...words.filter((each) => each !== word));
                  return (
                    <NarrowChip
                      key={word}
                      label={chip.label}
                      detail={chip.detail}
                      caution={chip.caution}
                      title={chip.title}
                      onRemove={() => write(rest)}
                      onEdit={
                        clause.kind === "field"
                          ? () => {
                              const [wop, negated] = unwire(clause.op, clause.not);
                              setNot(negated);
                              setEdit({ label: clause.label, op: wop, editing: word });
                              setQuery("");
                            }
                          : undefined
                      }
                    />
                  );
                })}
                {sorts.map((sort) => (
                  <NarrowChip
                    key={sort.key}
                    label={
                      vocabulary.fields.find((each) => each.sort === sort.key)?.label ?? sort.key
                    }
                    detail={`${sort.dir === "asc" ? "sort ↑" : "sort ↓"}${
                      state.sorts.length > 1 ? ` ${state.sorts.indexOf(sort) + 1}` : ""
                    }`}
                    title="A sort, applied in chip order; removing it keeps the others."
                    onRemove={() =>
                      onStateChange({
                        ...state,
                        sorts: state.sorts.filter((each) => each !== sort),
                      })
                    }
                  />
                ))}
              </div>
              <Button
                label={only ? `clear ${only}` : "clear conditions and sorts"}
                onClick={() => {
                  onStateChange(
                    only
                      ? {
                          ...state,
                          query: join(...words.filter((word) => !fieldOf(word, only))),
                          sorts: state.sorts.filter((sort) => sort.key !== onlySort),
                        }
                      : { ...state, query: "", sorts: [] },
                  );
                  onCommit();
                }}
              >
                {only ? `clear ${only}` : "clear all"}
              </Button>
            </div>
          )}
        </div>
      }
    />
  );
}

/** The table's Filters button: hover (or click, or Enter) opens the picker over the query. */
export function QueryWorkbench(props: QueryControl) {
  const [open, setOpen] = useState(false);
  const active = queryWords(props.state.query).filter((word) => {
    const clause = readClause(word);
    return (
      clause.kind === "field" ||
      props.vocabulary.filters?.some((filter) => filter.clause === word) ||
      (clause.kind === "word" && props.vocabulary.rules.some((rule) => rule.word === clause.word))
    );
  }).length;
  return (
    <HoverCard open={open} onOpenChange={setOpen}>
      <HoverCardTrigger
        kind="framed"
        data-table-filter-trigger
        aria-label="Filters"
        aria-keyshortcuts="Shift+F"
        className="t-small px-(--control-pad-x)"
      >
        <span className="flex items-center gap-1">
          <ListFilter aria-hidden className="size-3 shrink-0" />
          Filters
          {active > 0 && <span className="face-mono">{active}</span>}
          <ChevronDown aria-hidden className="size-2.5 shrink-0" />
        </span>
      </HoverCardTrigger>
      <PopoverContent
        aria-label="Filter workbench"
        className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        <QueryPicker {...props} onCommit={() => setOpen(false)} onClose={() => setOpen(false)} />
      </PopoverContent>
    </HoverCard>
  );
}

/** A header's button over the same picker, fixed to its column's field. */
export function ColumnMenu({
  label,
  heading,
  direction,
  rank,
  sortCount,
  right,
}: {
  right?: boolean;
  label: string;
  heading: ReactNode;
  direction: false | "asc" | "desc";
  rank: number;
  sortCount: number;
}) {
  const context = useContext(ColumnQuery);
  const [open, setOpen] = useState(false);
  if (!context) return null;
  const filters = queryWords(context.state.query).filter((word) => fieldOf(word, label)).length;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-colhead-trigger=""
        aria-label={`${label}: filter and sort`}
        className={cn(
          "flex w-full min-w-0 items-center gap-1 t-small",
          right ? "justify-end" : "justify-start",
        )}
      >
        <span className="role-colhead min-w-0 truncate">{heading}</span>
        {direction && <SortMark direction={direction} rank={rank} count={sortCount} />}
        {filters > 0 && (
          <span className="shrink-0 text-ink">
            <Funnel
              aria-label={`${filters} filter${filters === 1 ? "" : "s"} on ${label}`}
              className="size-2.5"
            />
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent
        aria-label={`${label} filter and sort`}
        className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        <QueryPicker
          {...context}
          only={label}
          onCommit={() => setOpen(false)}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}
