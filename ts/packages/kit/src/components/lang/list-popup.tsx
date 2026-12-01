import { ButtonKind } from "./button";
import { reachProps } from "./reach";
import { rowRevit, rowUniqueIds } from "./revit-target";
import { rowDamage } from "../master-table/model";
import type { Tone } from "../../lib/token";
import {
  Children,
  Fragment,
  isValidElement,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Popover, PopoverTrigger, PopoverContent } from "./popover-internal";
import { ChevronDown, Ellipsis } from "lucide-react";
import { SearchControl } from "./search-control";
import { OutcomeLine } from "./outcome";

import { CellHost } from "./cell";
import { Input } from "./input";
import { useCellNavigation } from "../master-table/cell-navigation";

import {
  useCollection,
  type Collection,
  type CollectionOptions,
  type VisibleRow,
} from "./collection";
import { Row, RowGroupHead, type RowState } from "./row";
import { WordInk, WordSlot, wordData, type WordState } from "./list-word";
import { TooltipHint } from "./tooltip";
import { focusQuiet } from "../../lib/utils";

/** What a caller draws for one item: the Row's slots and its own states. */
type RowParts = Omit<RowState, "cursor" | "selected"> & {
  lead?: ReactNode;
  label: ReactNode;
  aside?: ReactNode;
  sub?: ReactNode;
  lines?: 1 | 2;
  meta?: ReactNode;
  actions?: ReactNode;
  persistentActions?: boolean;
  /** A native tooltip: a measured fact too long for the meta slot. */
  title?: string;
  /** The row reads, it is not a choice: no option role, never cursored or picked, never refused,
   *  so buttons in its slots stay real buttons (a sentence with its fix beside it). */
  note?: boolean;
  /** Hover lights what the row stands for elsewhere (the one-focus law: anatomy parts). */
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
};

type ListProps<T> = Omit<CollectionOptions<T>, "target"> & {
  row: (item: T) => RowParts;
  "aria-label": string;
  /** Show a search input when the list is filterable and holds more than this many items. */
  searchAbove?: number;
  searchPlaceholder?: string;
  /** A press at the search field's end, optionally projected from the current picker level. */
  searchTrail?: ReactNode | ((level: number) => ReactNode);
  /** Empty and no-match are different stories with different exits. */
  empty: ReactNode;
  noMatch?: string;
  failure?: string;
  createLabel?: (text: string) => string;
  /** An input outside the list that owns its keys and query (the composer). */
  owner?: HTMLElement | null;
  /** Rows scroll inside this height; group heads stick. */
  maxHeight?: string;
  /** A control above the crumbs and rows (the composer's target/open switch). */
  header?: ReactNode;
  /** Optional mark beside a breadcrumb's bound word. */
  crumbMark?: (depth: number) => ReactNode;
  /** Verbs under the rows that are not rows (the head picker's "Clear target"); a ladder's
   * footer may differ per rung. */
  footer?: ReactNode | ((level: number) => ReactNode);
  /** Optional explanation of the cursor row. Metadata belongs in `row.meta`; do not repeat it here.
   * No explanation means no description area or separator. */
  detail?: (item: T) => ReactNode;
  /** Hand the collection to the caller (a table reads its selection, the composer its cursor). */
  onCollection?: (collection: Collection<T>) => void;
  /** False: group heads carry no member count (a list whose rows already carry a count). */
  groupCounts?: false;
  /** The scroll region, for a decoration that moves with the rows. */
  listRef?: (node: HTMLDivElement | null) => void;
};

/** The list's state line, beside retained rows or in place of an initial blank. */
export function StatusLine({ children, tone }: { children: ReactNode; tone?: Tone }) {
  return (
    <div className="dl-row" role="status" data-tone={tone} data-pending={tone ? undefined : ""}>
      {/* The label is a flex column; text-overflow reaches only a block child, so the words sit
          in one that ellipsizes (L3: a cut status line said "the profile names no"). */}
      <span className="dl-row-label">
        <span className="truncate">{children}</span>
      </span>
    </div>
  );
}

/** Empty layout groups are not footer content. Controls and other leaf elements are content. */
const hasContent = (node: ReactNode): boolean =>
  Children.toArray(node).some((child) => {
    if (typeof child === "string") return child.trim().length > 0;
    if (
      isValidElement<{ children?: ReactNode }>(child) &&
      (child.type === Fragment || child.type === "div" || child.type === "span")
    )
      return hasContent(child.props.children);
    return true;
  });

export function List<T>(props: ListProps<T>) {
  const [keyRegion, setKeyRegion] = useState<HTMLDivElement | null>(null);
  const [inputEl, setInputEl] = useState<HTMLInputElement | null>(null);
  const total = props.items?.length ?? Infinity;
  // A list that creates always takes typing: the typed text is the new value.
  const searchable =
    props.owner === undefined &&
    (props.onCreate !== undefined ||
      ((props.filter ?? "none") !== "none" && total > (props.searchAbove ?? 0)));
  const collection = useCollection<T>({
    ...props,
    refusalOf: (item) => props.row(item).refusal,
    noteOf: (item) => props.row(item).note === true,
    target: props.owner ?? keyRegion,
  });
  props.onCollection?.(collection);
  const { status, visible, query } = collection;
  useEffect(() => {
    if (searchable && inputEl && keyRegion?.contains(document.activeElement)) focusQuiet(inputEl);
  }, [collection.level, searchable, inputEl, keyRegion]);
  const cursorRow = visible.find((row) => row.key === collection.cursor);
  const footer = typeof props.footer === "function" ? props.footer(collection.level) : props.footer;
  const searchTrail =
    typeof props.searchTrail === "function"
      ? props.searchTrail(collection.level)
      : props.searchTrail;
  const description = cursorRow?.kind === "item" ? props.detail?.(cursorRow.item) : null;
  const meta = cursorRow?.kind === "item" ? props.row(cursorRow.item).meta : null;
  const detail =
    typeof description === "string" &&
    typeof meta === "string" &&
    description.trim() === meta.trim()
      ? null
      : description;
  // An owner (the composer's textarea, a free-text input) points at the list and its cursor.
  const owner = props.owner;
  const active = collection.inputProps["aria-activedescendant"];
  useEffect(() => {
    if (!owner) return;
    owner.setAttribute("aria-controls", collection.listProps.id);
    owner.setAttribute("aria-expanded", "true");
    if (active) owner.setAttribute("aria-activedescendant", active);
    else owner.removeAttribute("aria-activedescendant");
    return () => {
      owner.removeAttribute("aria-activedescendant");
      owner.removeAttribute("aria-controls");
      owner.setAttribute("aria-expanded", "false");
    };
  }, [owner, active, collection.listProps.id]);
  // The crumb band shows only once some rung has a word: a ladder whose first rung has none (a
  // menu) shows crumbs once it has walked in, and a scoped ladder (a column) never does.
  const crumbs =
    props.levels && props.levels.length > 1 && (collection.level > 0 || props.levels[0]!.label)
      ? props.levels.map((rung, depth) => {
          const step = collection.path[depth];
          return rung.crumb ?? (step !== undefined ? props.labelOf(step) : rung.label);
        })
      : [];
  const render = (row: VisibleRow<T>) => {
    if (row.kind === "head")
      return (
        <RowGroupHead
          key={row.key}
          label={row.label}
          count={props.groupCounts === false ? undefined : row.count}
        />
      );
    if (row.kind === "create") {
      const { onClick, ...rest } = collection.rowProps(row.key);
      return (
        <Row
          key={row.key}
          {...rest}
          onClick={onClick}
          lead="＋"
          label={
            props.levels?.[collection.level]?.createLabel?.(row.text) ??
            props.createLabel?.(row.text) ??
            `new “${row.text}”`
          }
        />
      );
    }
    if (row.kind === "more")
      return (
        <Row
          key={row.key}
          {...collection.rowProps(row.key)}
          lead={<Ellipsis aria-hidden />}
          label={
            <span className="text-ink-2">{`${row.count} more ${row.group.toLowerCase()}`}</span>
          }
        />
      );
    const { note, ...slots } = props.row(row.item);
    if (note) return <Row key={row.key} data-key={row.key} {...slots} />;
    return (
      <Row
        key={row.key}
        {...collection.rowProps(row.key)}
        {...slots}
        revit={slots.revit ?? rowRevit(row.item, row.key)}
        uniqueIds={slots.uniqueIds ?? rowUniqueIds(row.item)}
        damage={slots.damage ?? rowDamage(row.item)}
      />
    );
  };
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-list=""
      aria-busy={collection.listProps["aria-busy"]}
      data-reading={collection.reading}
      // An input-owned list never takes focus from its owner: a click picks, the caret stays.
      onMouseDown={props.owner !== undefined ? (event) => event.preventDefault() : undefined}
    >
      {props.header ? <div className="hairline-b p-1">{props.header}</div> : null}
      {crumbs.some(Boolean) ? (
        <div className="hairline-b flex flex-wrap items-baseline gap-1 px-(--item-mark-pad-x) py-1 t-small">
          {crumbs.map((word, depth) => {
            // A rung with no word (a menu's drill-in, a column's scope) draws no crumb.
            if (!word) return null;
            return (
              <span key={depth} className="inline-flex items-baseline gap-1">
                {depth > 0 ? <span className="text-ink-mute">›</span> : null}
                <button
                  type="button"
                  // Off the tab order: focus opens in the search, where the list's keys live;
                  // Escape walks up a rung.
                  tabIndex={-1}
                  aria-current={depth === collection.level ? "step" : undefined}
                  className={depth === collection.level ? "text-ink underline" : "text-ink-2"}
                  onClick={() => collection.backTo(depth)}
                >
                  {word}
                  {props.crumbMark?.(depth)}
                </button>
              </span>
            );
          })}
        </div>
      ) : null}
      <div ref={setKeyRegion} className="flex min-h-0 flex-1 flex-col">
        {!searchable && collection.reading === "pending" && collection.hasItems ? (
          <div data-list-bar="">
            <OutcomeLine kind="busy" label="reading…" />
          </div>
        ) : null}
        {searchable ? (
          // A list's query is a command line across its top edge, on the rows' text edge.
          <SearchControl
            face="bar"
            trail={
              collection.reading === "pending" && collection.hasItems ? (
                <>
                  <OutcomeLine kind="busy" label="reading…" />
                  {searchTrail}
                </>
              ) : (
                searchTrail
              )
            }
          >
            <input
              ref={setInputEl}
              {...collection.inputProps}
              aria-label={`${props["aria-label"]} search`}
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-ink-2"
              placeholder={props.searchPlaceholder ?? "search…"}
              value={query}
              onChange={(event) => collection.setQuery(event.target.value)}
            />
          </SearchControl>
        ) : null}
        <div
          ref={props.listRef}
          {...collection.listProps}
          aria-label={props["aria-label"]}
          tabIndex={searchable || props.owner !== undefined ? -1 : 0}
          className="min-h-0 flex-1 overflow-y-auto outline-none"
          style={{ maxHeight: props.maxHeight }}
        >
          {status === "refused" ? (
            <StatusLine tone="caution">{props.levels?.[collection.level]?.refusal}</StatusLine>
          ) : status === "pending" && !collection.hasItems ? (
            <StatusLine>reading…</StatusLine>
          ) : status === "failed" ? (
            <StatusLine tone="caution">{props.failure ?? "read failed"}</StatusLine>
          ) : status === "empty" ? (
            <StatusLine>{props.levels?.[collection.level]?.note ?? props.empty}</StatusLine>
          ) : status === "no-match" && !visible.length ? (
            <StatusLine>{props.noMatch ?? `nothing matches “${query.trim()}”`}</StatusLine>
          ) : null}
          {status !== "refused" && (collection.reading === "ready" || collection.hasItems)
            ? visible.map(render)
            : null}
        </div>
      </div>
      {hasContent(detail) ? (
        <TooltipHint content={detail}>
          <div className="dl-list-detail hairline-t" data-list-detail="">
            {detail}
          </div>
        </TooltipHint>
      ) : null}
      {hasContent(footer) ? (
        <div data-list-footer="" className="hairline-t px-1 pt-1">
          <ButtonKind value="quiet">{footer}</ButtonKind>
        </div>
      ) : null}
    </div>
  );
}

/** What a popup is for, which sizes it whatever it is anchored to: a `picker` varies only within
 *  a compact two-rem band, a `menu` is compact, an `autocomplete` is a fixed measure under a caret, a `workbench` is
 *  a working surface over the page. One surface, one padding. */
export type PopupPurpose = "picker" | "menu" | "autocomplete" | "workbench";

const PURPOSE_SIZE: Record<PopupPurpose, string> = {
  picker:
    "w-max min-w-[min(18rem,var(--available-width))] max-w-[min(20rem,var(--available-width))]",
  menu: "min-w-48 max-w-[min(20rem,var(--available-width))]",
  autocomplete: "w-[min(28rem,var(--available-width))]",
  workbench: "w-[min(52rem,var(--available-width))]",
};

type PopupFrameProps = {
  children: ReactNode;
  anchor?: Element | null;
  label: string;
  /** An input-owned popup never takes focus: the owner keeps the caret and the keys. */
  owned?: boolean;
  /** Opened by hover: focus enters only for a keyboard open. */
  hover?: boolean;
  purpose?: PopupPurpose;
  side?: "top" | "bottom";
  align?: "start" | "end";
  /** Distance from the anchor; a function is measured each time the popup is placed. */
  sideOffset?: number | (() => number);
  /** Hung from a line's lower edge: square top corners, and it drops as it arrives. */
  hang?: boolean;
};

/** The one popup surface: positioned by Base UI, drawn by the kit. */
export function PopupFrame({
  children,
  anchor,
  label,
  owned,
  hover,
  purpose = "picker",
  side = "bottom",
  align = "start",
  sideOffset,
  hang,
}: PopupFrameProps) {
  const popupRef = useRef<HTMLDivElement>(null);
  return (
    <PopoverContent
      anchor={anchor ?? undefined}
      side={side}
      align={align}
      {...(sideOffset === undefined
        ? {}
        : { sideOffset: typeof sideOffset === "function" ? () => sideOffset() : sideOffset })}
      aria-label={label}
      ref={popupRef}
      // The search input takes the open, not the first tabbable (a `searchTrail` button).
      initialFocus={
        owned
          ? false
          : (event) =>
              hover && event !== "keyboard"
                ? false
                : (popupRef.current?.querySelector<HTMLElement>("[data-search-field] input") ??
                  true)
      }
      finalFocus={owned ? false : undefined}
      data-list-popup=""
      data-hang={hang ? "" : undefined}
      data-purpose={purpose}
      style={
        purpose === "picker"
          ? { maxHeight: "min(16rem, 50dvh, var(--available-height, 100dvh))" }
          : undefined
      }
      className={`flex w-auto flex-col overflow-hidden p-1 ${PURPOSE_SIZE[purpose]}`}
    >
      {children}
    </PopoverContent>
  );
}

/**
 * The trigger's shapes, one recipe (face by role, not by call site). `inline` is a quiet word
 * in running chrome (a chip, a head), `control` wears the control frame beside buttons, `fill` stretches to its cell or column head (mono, item
 * height, chevron on the right edge), `field` is a form field at control height.
 */
const TRIGGER_FACE = {
  /** A word in a sentence (the shell's line): on a rule, dotted when held, dashed when derived.
   *  Its paint and its states are `list-word.css`. */
  word: "cursor-pointer disabled:cursor-not-allowed disabled:text-ink-2",
  inline: "inline-flex min-w-0 cursor-pointer items-center gap-1 t-small",
  /** A picker beside buttons: the one control frame at control height, as wide as its words. */
  control:
    "dl-control inline-flex h-(--control-h) min-w-0 cursor-pointer items-center gap-1 px-(--control-pad-x) t-small not-data-tone:text-ink",
  fill: "flex h-(--item-h) w-full min-w-0 cursor-pointer items-center justify-between gap-1 px-1 t-small face-mono",
  field:
    "dl-control flex w-full min-w-0 cursor-pointer items-center justify-between gap-1 px-(--control-pad-x) t-small",
  /** The left edge of a `ListSegmentInput`: no frame of its own, a rule between it and the input. */
  segment:
    "flex shrink-0 cursor-pointer items-center gap-1 border-r border-line px-2 t-small transition-colors data-popup-open:bg-line/40 disabled:cursor-not-allowed",
  /** A glyph alone (a row's "…" menu): item-high square, no frame, no chevron — the glyph is the
   *  verb. Its ink rises on hover and while open; the row's own ground shows through. */
  icon: "inline-flex size-(--item-h) shrink-0 cursor-pointer items-center justify-center text-ink-2 data-popup-open:text-ink [&>svg]:size-[1.2em]",
} as const;

type TriggerFace = keyof typeof TRIGGER_FACE;

/** A popup's trigger in one of the kit's faces; the chevron is the face's own. Any Base UI
 *  `Popover` takes it, so a non-list popup opens from the same face. */
function PopupTrigger({
  face = "inline",
  children,
  ...props
}: Omit<ComponentProps<typeof PopoverTrigger>, "className" | "children"> & {
  face?: TriggerFace;
  children: ReactNode;
  "data-derived"?: string;
  "data-tone"?: Tone;
  "data-unset"?: string;
  "data-must"?: string;
  "data-refused"?: string;
}) {
  return (
    <PopoverTrigger
      {...reachProps()}
      className={TRIGGER_FACE[face]}
      data-list-trigger={face}
      {...props}
    >
      {face === "word" ? (
        <WordInk>{children}</WordInk>
      ) : face === "icon" ? (
        children
      ) : (
        <>
          <span className="flex min-w-0 flex-1 items-center gap-1">
            {/* Text in a flex box never ellipsizes, so a plain label gets its own truncating box
                (L3: the word sheds before the chevron is reached). */}
            {typeof children === "string" || typeof children === "number" ? (
              <span className="min-w-0 truncate">{children}</span>
            ) : (
              children
            )}
          </span>
          <ChevronDown aria-hidden className="size-3 shrink-0 text-ink-2" />
        </>
      )}
    </PopoverTrigger>
  );
}

/** A popup list opened by a trigger or anchored to a caret the caller owns. */
export function ListPopup<T>({
  anchor,
  trigger,
  face = "inline",
  triggerLabel,
  title,
  disabled,
  derived,
  caution,
  open: controlled,
  onOpenChange,
  caret,
  side,
  purpose = anchor === "caret" ? "autocomplete" : "picker",
  hang,
  unset,
  must,
  refusal,
  ...list
}: ListProps<T> &
  WordState & {
    anchor: "trigger" | "caret";
    /** anchor=trigger: the button's face (the chevron is the trigger's own). */
    trigger?: ReactNode;
    face?: TriggerFace;
    /** The trigger's accessible name, when its face is a value. */
    triggerLabel?: string;
    title?: string;
    disabled?: boolean;
    /** face=word: the value was reported by the world, not chosen (house law 8): dashed. */
    derived?: boolean;
    /** The trigger's feed disagrees or its ladder is incomplete: the caution tone. */
    caution?: boolean;
    /** anchor=caret: the caller opens it and points at the caret. */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    caret?: Element | null;
    /** anchor=caret: which side of it the list opens on (the composer's opens above the box). */
    side?: "top" | "bottom";
    /** Default: `autocomplete` at a caret, `picker` from a trigger. */
    purpose?: PopupPurpose;
    /** anchor=trigger: hang the list from this element's lower edge (a line), overlapping it by
     *  1 px, instead of floating it under the trigger. */
    hang?: Element | null;
  }) {
  const [own, setOwn] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const open = controlled ?? own;
  const setOpen = (next: boolean) => {
    if (next === open) return;
    setOwn(next);
    onOpenChange?.(next);
  };
  const hangOffset = hang
    ? () =>
        hang.getBoundingClientRect().bottom -
        (triggerRef.current?.getBoundingClientRect().bottom ?? 0) -
        1
    : undefined;
  const triggerEl =
    anchor === "trigger" ? (
      <TooltipHint content={title}>
        <PopupTrigger
          ref={triggerRef}
          face={face}
          aria-haspopup="listbox"
          aria-label={triggerLabel}
          disabled={disabled}
          data-derived={derived ? "" : undefined}
          data-tone={caution ? "caution" : undefined}
          {...wordData({ unset, must, refusal })}
        >
          {trigger}
        </PopupTrigger>
      </TooltipHint>
    ) : null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {face === "word" && triggerEl ? (
        <WordSlot refusal={refusal}>{triggerEl}</WordSlot>
      ) : (
        triggerEl
      )}
      {/* Base UI's portal owns the exit so it can remove the trigger's focus guards. */}
      <PopupFrame
        anchor={anchor === "caret" ? caret : undefined}
        side={side}
        label={list["aria-label"]}
        owned={list.owner !== undefined}
        purpose={purpose}
        sideOffset={hangOffset}
        hang={hang !== undefined && hang !== null}
      >
        <List
          {...list}
          filter={list.filter ?? (purpose === "picker" ? "words" : "none")}
          searchAbove={
            list.searchAbove ?? (list.filter === undefined && purpose === "picker" ? 7 : 0)
          }
          onPick={(item, path, context) => {
            list.onPick?.(item, path, context);
            if (list.select !== "multi") setOpen(false);
          }}
          onEscape={() => {
            list.onEscape?.();
            setOpen(false);
          }}
        />
      </PopupFrame>
    </Popover>
  );
}

/** A multi trigger's face: the picked values as chips at item density, or what none means. */
export function ListChips({ labels, none }: { labels: readonly ReactNode[]; none: ReactNode }) {
  if (!labels.length) return <span className="truncate text-ink-2">{none}</span>;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1 py-0.5">
      {labels.map((label, index) => (
        <span key={index} className="rounded-sm bg-ink-2/10 px-1 whitespace-nowrap">
          {label}
        </span>
      ))}
    </span>
  );
}

/**
 * A FIELD WHOSE KIND IS PICKED ON ITS LEFT EDGE: one perimeter, a segment trigger, an embedded
 * input. The pick decides what the input takes; a pick that fixes the value disables the input and
 * shows the fixed value as its placeholder.
 */
export function ListSegmentInput<T>({
  popup,
  ...input
}: {
  popup: Omit<ListProps<T>, "select"> & {
    selected: readonly string[];
    trigger: ReactNode;
    triggerLabel: string;
    title?: string;
  };
} & Omit<ComponentProps<typeof Input>, "surface">) {
  return (
    <span className="dl-control flex w-full min-w-0 items-stretch overflow-hidden">
      <ListPopup<T> {...popup} select="single" anchor="trigger" face="segment" />
      <Input {...input} surface="embedded" />
    </span>
  );
}

/**
 * Free text with suggestions (replaces `<datalist>`). The input owns the value, the query and
 * the keys; the list only suggests, so Enter keeps what was typed unless a row is cursored.
 */
export function ListInput({
  id,
  value,
  onChange,
  suggestions,
  "aria-label": label,
  placeholder,
  disabled,
  mono,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  /** A suggestion's value is what a pick writes; its label, when it differs, reads beside it. */
  suggestions: readonly { value: string; label?: string }[];
  "aria-label": string;
  placeholder?: string;
  disabled?: boolean;
  mono?: boolean;
}) {
  const [input, setInput] = useState<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <input
        ref={setInput}
        id={id}
        aria-label={label}
        placeholder={placeholder}
        disabled={disabled}
        value={value}
        autoComplete="off"
        className={`dl-control w-full min-w-0 px-(--control-pad-x) t-small placeholder:text-ink-2${mono ? " face-mono" : ""}`}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
        }}
      />
      <ListPopup<{ value: string; label?: string }>
        anchor="caret"
        caret={input}
        owner={input}
        open={open && suggestions.length > 0}
        onOpenChange={setOpen}
        query={value}
        autoCursor={false}
        aria-label={`${label} suggestions`}
        items={suggestions}
        keyOf={(s) => s.value}
        labelOf={(s) => s.value}
        filter="substring"
        empty="no suggestions"
        maxHeight="12rem"
        onPick={(s) => onChange(s.value)}
        row={(s) => ({
          label: mono ? <span className="face-mono">{s.value}</span> : s.value,
          meta: s.label && s.label !== s.value ? s.label : undefined,
        })}
      />
    </>
  );
}

/**
 * The in-cell select. At rest it is one button in the cell and nothing else: no popover
 * root, no portal, no collection. The table's Enter/F2 edit opens it (it declares itself the
 * cell's editor); the list opens under the td; Tab/Shift-Tab close it and move the cell; Escape or
 * a pick close it and hand focus back to the td.
 */
export function CellListSelect<T>({
  value,
  display,
  invalid,
  title,
  ...list
}: Omit<ListProps<T>, "onEscape" | "onTab"> & {
  value: string;
  display?: ReactNode;
  /** The cell's refusal: the one alarm, spent as an ink + wash mix on the resting face. */
  invalid?: boolean;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  // A printable key on the td opens the list already filtered by it.
  const [initial, setInitial] = useState("");
  const host = useContext(CellHost);
  const move = useCellNavigation();
  const close = () => {
    setOpen(false);
    focusQuiet(host?.current);
  };
  return (
    <>
      <TooltipHint content={title}>
        <button
          type="button"
          tabIndex={-1}
          data-cell-editor=""
          data-cell-query=""
          data-tone={invalid ? "alarm" : undefined}
          data-wash={invalid ? "" : undefined}
          className="flex h-(--item-h) w-full min-w-0 items-center justify-between gap-1 px-1 face-mono"
          onClick={(event) => {
            setInitial(event.currentTarget.dataset.query ?? "");
            delete event.currentTarget.dataset.query;
            setOpen(true);
          }}
        >
          {display ?? value}
          <span aria-hidden className="text-ink-2">
            ▾
          </span>
        </button>
      </TooltipHint>
      {open ? (
        <Popover open onOpenChange={(next) => (next ? undefined : close())}>
          <PopupFrame anchor={host?.current} label={list["aria-label"]}>
            <List
              {...list}
              initialQuery={initial}
              filter={list.filter ?? "substring"}
              onPick={(item, path, context) => {
                list.onPick?.(item, path, context);
                close();
              }}
              onEscape={close}
              onTab={(back) => {
                // The move starts from the td, never from the list's own input in the portal.
                close();
                return move?.(back ? "left" : "right") ?? false;
              }}
            />
          </PopupFrame>
        </Popover>
      ) : null}
    </>
  );
}

import { Dialog, DialogContent } from "./dialog";

/** One destination-picker body; callers supply the catalogue, row anatomy and verbs. */
export function CommandPalette<T>({
  open,
  onOpenChange,
  presentation = "dialog",
  anchor,
  sideOffset = 4,
  ...list
}: Parameters<typeof List<T>>[0] & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  presentation?: "dialog" | "anchored";
  anchor?: HTMLElement | null;
  sideOffset?: number;
}) {
  const body = (
    <List<T>
      {...list}
      owner={presentation === "anchored" ? (list.owner ?? anchor ?? undefined) : list.owner}
      onPick={(item, path, context) => {
        list.onPick?.(item, path, context);
        onOpenChange(false);
      }}
      onEscape={() => {
        list.onEscape?.();
        onOpenChange(false);
      }}
    />
  );
  if (presentation === "anchored")
    return anchor ? (
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverContent
          anchor={anchor}
          sideOffset={sideOffset}
          initialFocus={false}
          finalFocus={false}
          aria-label={list["aria-label"]}
          data-surface="page"
          data-command-palette="anchored"
          className="block w-auto max-w-none overflow-hidden p-1"
          style={{ width: "min(max(24rem, var(--anchor-width)), calc(100vw - 16px))" }}
        >
          {open ? body : null}
        </PopoverContent>
      </Popover>
    ) : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent pad="none" showCloseButton={false} aria-label={list["aria-label"]}>
        {body}
      </DialogContent>
    </Dialog>
  );
}
