/** Unified Row primitive (div/tr), RowGroupHead, and shared collection chrome. */
import type { Virtualizer } from "@tanstack/react-virtual";
import { ChevronRight, Flame, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref as ReactRef,
  type RefObject,
} from "react";
import type { ScopeKey } from "../../keys";
import { cn } from "../../lib/utils";
import { elementKey, mention, useMention, type Ref } from "../lang/attention";
import { Button, ButtonIcon, ButtonKind } from "../lang/button";
import { NarrowChip } from "../lang/chip";
import { EmptyState } from "../lang/empty";
import { land } from "../lang/land";
import { OutcomeLine } from "../lang/outcome";
import { reachProps } from "../lang/reach";
import { useRevitTarget, type RevitElementReference } from "../lang/revit-target";
import { TooltipHint } from "../lang/tooltip";
import type { ListReading } from "./engine";
import "./collection.css";

export interface SearchKeyOwner {
  region: () => HTMLElement | null;
  focus: () => void;
}
export interface SearchPill {
  key: string;
  label: string;
  title: string;
  onRemove: () => void;
}

const searchOwners: SearchKeyOwner[] = [];
const INPUT_SEL = 'input, textarea, select, [contenteditable="true"], [role="textbox"]';
const INTERACTIVE_SEL = `${INPUT_SEL}, button, a[href], [role="combobox"], [data-list-search]`;
const SEARCH_CLS =
  "flex min-h-(--control-h) min-w-0 flex-1 flex-wrap items-center gap-1 rounded-control border border-line bg-line/20 px-(--control-pad-x)";
const SHELF_CLS =
  "flex h-(--item-h) w-full min-w-0 cursor-pointer items-center gap-1.5 px-(--item-pad-x) t-small t-upper aria-disabled:cursor-default";
const ROW_CLS =
  "relative flex min-h-(--item-h) min-w-0 items-center gap-1.5 px-(--item-pad-x) t-small text-ink transition-colors outline-offset-[-2px]";

export const isInputTarget = (t: EventTarget | null) =>
  t instanceof Element && Boolean(t.closest(INPUT_SEL));
export const isInteractiveDescendant = (t: EventTarget | null) =>
  t instanceof Element && Boolean(t.closest(INTERACTIVE_SEL));

function onGlobalSlash(e: globalThis.KeyboardEvent) {
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
  if (document.activeElement?.matches(INPUT_SEL)) return;
  const live = searchOwners
    .map((owner) => ({ owner, el: owner.region() }))
    .filter((x): x is { owner: SearchKeyOwner; el: HTMLElement } => Boolean(x.el?.isConnected));
  const active = document.activeElement;
  const hit =
    live.find((x) => active && x.el.contains(active)) ??
    live.find((x) => x.el.matches(":hover")) ??
    live[0];
  if (!hit) return;
  e.preventDefault();
  hit.owner.focus();
}

export function useSearchKey(owner: SearchKeyOwner): void {
  const ref = useRef(owner);
  ref.current = owner;
  useEffect(() => {
    const entry: SearchKeyOwner = {
      region: () => ref.current.region(),
      focus: () => ref.current.focus(),
    };
    if (searchOwners.push(entry) === 1 && typeof Element !== "undefined") {
      document.body.addEventListener("keydown", onGlobalSlash);
    }
    return () => {
      const idx = searchOwners.indexOf(entry);
      if (idx >= 0) searchOwners.splice(idx, 1);
      if (!searchOwners.length && typeof Element !== "undefined") {
        document.body.removeEventListener("keydown", onGlobalSlash);
      }
    };
  }, []);
}

export function SearchBox(p: {
  value: string;
  onChange: (v: string) => void;
  onClear: () => void;
  onBlur?: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  ariaLabel: string;
  placeholder: string;
  clearLabel?: string;
  showClear?: boolean;
  pills?: readonly SearchPill[];
  inputRef?: RefObject<HTMLInputElement | null>;
  region?: () => HTMLElement | null;
  className?: string;
}) {
  const localRef = useRef<HTMLInputElement | null>(null);
  const elRef = p.inputRef ?? localRef;
  useSearchKey({
    region: () => p.region?.() ?? null,
    focus: () => {
      elRef.current?.focus();
      elRef.current?.select();
    },
  });
  const clear = () => {
    p.onClear();
    elRef.current?.focus();
  };
  return (
    <div data-list-search="" data-control-frame="" className={cn(SEARCH_CLS, p.className)}>
      <Search aria-hidden="true" className="size-3 shrink-0 text-ink-mute" />
      {p.pills?.map(({ key, ...pill }) => (
        <NarrowChip key={key} {...pill} />
      ))}
      <input
        ref={elRef}
        type="search"
        value={p.value}
        aria-label={p.ariaLabel}
        placeholder={p.placeholder}
        onChange={(e) => p.onChange(e.target.value)}
        onBlur={p.onBlur}
        onKeyDown={p.onKeyDown}
        className="min-w-16 flex-1 bg-transparent t-small text-ink placeholder:text-ink-2 outline-none"
      />
      {(p.showClear ?? Boolean(p.value)) && (
        <Button icon={X} label={p.clearLabel ?? "Clear search"} onClick={clear} />
      )}
    </div>
  );
}

export function CollectionFeedback(p: {
  reading: ListReading;
  failure?: string;
  total: number;
  shown: number;
  empty?: ReactNode | { message: string; exit: string };
  filteredLabel?: string;
  onClearFilter?: () => void;
}) {
  if (p.shown > 0) return null;
  if (p.total === 0 && p.reading !== "ready") {
    const failed = p.reading === "failed";
    return (
      <div
        role="status"
        className="px-(--item-pad-x) py-2"
        data-tone={failed ? "caution" : undefined}
      >
        <OutcomeLine
          kind={failed ? "error" : "busy"}
          label={failed ? (p.failure ?? "read failed") : "reading…"}
        />
      </div>
    );
  }
  if (p.total === 0 && p.empty != null) {
    const spec =
      typeof p.empty === "object" && "message" in p.empty && "exit" in p.empty
        ? (p.empty as { message: string; exit: string })
        : null;
    return (
      <div className="px-(--item-pad-x) py-3">
        {spec ? (
          <EmptyState story="scope" exit={spec.exit}>
            {spec.message}
          </EmptyState>
        ) : (
          (p.empty as ReactNode)
        )}
      </div>
    );
  }
  if (p.total > 0 && p.filteredLabel && p.onClearFilter) {
    return (
      <div role="status" className="flex flex-col items-start gap-2 px-(--item-pad-x) py-3">
        <EmptyState
          story="filter"
          exit="Clear the search to see all rows"
        >{`No matching ${p.filteredLabel}`}</EmptyState>
        <Button kind="framed" label="Clear search" onClick={p.onClearFilter}>
          Clear search
        </Button>
      </div>
    );
  }
  return null;
}

const Shelf = (p: { label: string; count?: number; edits?: number }) => (
  <>
    <span className="shrink-0 truncate">{p.label}</span>
    {p.count !== undefined && <span className="shrink-0 face-mono text-ink-mute">{p.count}</span>}
    {Boolean(p.edits) && (
      <span className="shrink-0 face-mono text-ink" data-tone="commit">{`${p.edits} edit`}</span>
    )}
    <span data-slot="rule" aria-hidden="true" className="min-w-2 flex-1 hairline-t" />
  </>
);

export function SectionShelf(p: {
  label: string;
  count: number;
  edits?: number;
  expanded: boolean;
  collapsible?: boolean;
  onToggle: () => void;
  sticky?: boolean;
}) {
  const can = p.collapsible ?? true;
  const btn = (
    <button
      type="button"
      data-list-section-head={p.sticky ? "" : undefined}
      data-disclosure=""
      data-surface="artifact"
      aria-expanded={p.expanded}
      aria-disabled={!can || undefined}
      onClick={() => can && p.onToggle()}
      className={SHELF_CLS}
    >
      <ChevronRight
        aria-hidden="true"
        className={cn("size-3 shrink-0 text-ink-2 transition-transform", p.expanded && "rotate-90")}
      />
      <Shelf label={p.label} count={p.count} edits={p.edits} />
    </button>
  );
  return p.sticky ? <div data-list-section-wrap="">{btn}</div> : btn;
}

export function RowGroupHead(p: { label: string; count?: number; className?: string }) {
  if (!p.label.trim())
    return (
      <div role="separator" data-slot="row-sep" className={cn("my-1 hairline-t", p.className)} />
    );
  return (
    <div
      role="presentation"
      data-slot="row-head"
      className={cn(
        "flex h-(--item-h) min-w-0 items-center gap-2 px-(--item-pad-x) t-small t-upper",
        p.className,
      )}
    >
      <Shelf label={p.label} count={p.count} />
    </div>
  );
}

export const makeScopeKey = (
  hotkey: ScopeKey["hotkey"],
  label: string,
  run: (e: globalThis.KeyboardEvent) => boolean | void,
  available?: () => boolean,
): ScopeKey => ({
  hotkey,
  label,
  available,
  callback: (e) => {
    if (run(e) !== false) e.preventDefault();
  },
  options: { preventDefault: false },
});

export function scrollDom(
  host: HTMLElement | null,
  selector: string,
  opts?: {
    virtual?: { virtualizer: Virtualizer<HTMLElement, Element>; index: number };
    pulse?: boolean;
    onFound?: (el: HTMLElement) => void;
  },
) {
  if (opts?.virtual && opts.virtual.index >= 0) {
    opts.virtual.virtualizer.scrollToIndex(opts.virtual.index, { align: "auto" });
  }
  requestAnimationFrame(() => {
    const el = host?.querySelector<HTMLElement>(selector);
    if (!el) return;
    if (opts?.pulse) land(el);
    else el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    opts?.onFound?.(el);
  });
}

/* ── Unified Row Primitive (div & tr modes) ──────────────────────────────────────────── */

export interface RowState {
  stage?: "clean" | "edit" | "proposed";
  author?: "user" | "pea" | "unknown";
  cursor?: boolean;
  selected?: boolean;
  active?: boolean;
  pending?: boolean;
  failed?: boolean;
  damage?: string | null;
  refusal?: string | null;
}
interface RowCommon extends RowState {
  className?: string;
  title?: string;
  subject?: Ref;
  revit?: readonly number[];
  revitRefs?: readonly RevitElementReference[];
  uniqueIds?: readonly string[];
  "data-key"?: string;
  "data-index"?: number;
}
export interface RowDivProps
  extends RowCommon, Omit<ComponentProps<"div">, "title" | "className" | "children"> {
  as?: "div";
  lead?: ReactNode;
  eyebrow?: ReactNode;
  label: ReactNode;
  aside?: ReactNode;
  sub?: ReactNode;
  lines?: 1 | 2 | 3;
  meta?: ReactNode;
  metaFill?: boolean;
  actions?: ReactNode;
  persistentActions?: boolean;
  band?: ReactNode;
  note?: boolean;
  depth?: number;
  expanded?: boolean;
  onToggle?: () => void;
  ref?: ReactRef<HTMLDivElement>;
}
interface RowTrProps extends RowCommon, Omit<ComponentProps<"tr">, "title" | "className"> {
  as: "tr";
  children?: ReactNode;
  ref?: ReactRef<HTMLTableRowElement>;
}
export type RowProps = RowDivProps | RowTrProps;

const stopEvent = (e: { stopPropagation(): void }) => e.stopPropagation();
const flag = (v?: boolean) => (v ? "" : undefined);
const joinTip = (...parts: (string | null | undefined)[]) =>
  parts.filter(Boolean).join(" · ") || undefined;
const ROW_OWN = new Set([
  "as",
  "stage",
  "author",
  "cursor",
  "selected",
  "active",
  "pending",
  "failed",
  "damage",
  "refusal",
  "subject",
  "revit",
  "revitRefs",
  "uniqueIds",
  "className",
  "title",
  "children",
  "lead",
  "eyebrow",
  "label",
  "aside",
  "sub",
  "lines",
  "meta",
  "metaFill",
  "actions",
  "persistentActions",
  "band",
  "note",
  "depth",
  "expanded",
  "onToggle",
  "onClick",
  "onPointerEnter",
  "onFocus",
  "style",
]);
function domRest(obj: object) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (!ROW_OWN.has(k)) out[k] = v;
  return out;
}

export function Row(p: RowProps) {
  const mark = useMention();
  const target = useRevitTarget(p.revit, p.revitRefs);
  const titleRef = useRef<HTMLSpanElement | null>(null);
  const [cutTip, setCutTip] = useState<string | undefined>(undefined);
  const note = p.as !== "tr" && Boolean(p.note);
  const checkCut = useCallback(() => {
    const el = titleRef.current;
    if (!el || note) return setCutTip(undefined);
    const text = el.textContent?.trim();
    setCutTip(text && el.scrollWidth > el.clientWidth + 1 ? text : undefined);
  }, [note]);

  const refused = Boolean(p.refusal);
  const shared = {
    ...reachProps(),
    ...(p.subject ? mention(p.subject) : p.uniqueIds?.[0] ? mark(elementKey(p.uniqueIds[0])) : {}),
    ...target,
    "data-stage": p.stage && p.stage !== "clean" ? p.stage : undefined,
    "data-edit-by": p.stage && p.stage !== "clean" ? (p.author ?? "unknown") : undefined,
    "data-cursor": flag(p.cursor),
    "data-selected": flag(p.selected),
    "data-active": flag(p.active),
    "data-pending": flag(p.pending),
    "data-failed": flag(p.failed),
    "data-damage": p.damage || undefined,
    "aria-disabled": refused || undefined,
    "aria-description": refused ? p.refusal! : undefined,
    "aria-selected": p.selected || undefined,
  };

  if (p.as === "tr") {
    const tip = joinTip(p.damage, p.refusal, p.title);
    const tr = (
      <tr
        {...domRest(p)}
        {...shared}
        style={p.style}
        onClick={p.onClick}
        onPointerEnter={p.onPointerEnter}
        onFocus={p.onFocus}
        data-row="tr"
        className={cn("t-small text-ink transition-colors", p.className)}
      >
        {p.children}
      </tr>
    );
    return tip ? <TooltipHint content={tip}>{tr}</TooltipHint> : tr;
  }

  const lines = p.lines ?? 1;
  const depth = p.depth ?? 0;
  const vDepth = Math.min(4, Math.max(0, depth));
  const rowStyle = (vDepth > 0 ? { ...p.style, "--row-depth": vDepth } : p.style) as CSSProperties;
  const hooks = shared as {
    onPointerEnter?: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onFocus?: (e: FocusEvent<HTMLDivElement>) => void;
  };
  const onEnter = (e: ReactPointerEvent<HTMLDivElement>) => {
    checkCut();
    hooks.onPointerEnter?.(e);
    p.onPointerEnter?.(e);
  };
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    checkCut();
    hooks.onFocus?.(e);
    p.onFocus?.(e);
  };

  const inner = (
    <div
      {...domRest(p)}
      {...shared}
      data-slot="row"
      data-meta-fill={flag(p.metaFill)}
      data-note={flag(note)}
      data-depth={depth > 0 ? vDepth : undefined}
      style={rowStyle}
      className={cn(
        ROW_CLS,
        note ? "cursor-default select-text" : "cursor-pointer select-none",
        refused && "cursor-not-allowed opacity-60",
        p.className,
      )}
      onClick={(e) => !refused && p.onClick?.(e)}
      onPointerEnter={onEnter}
      onFocus={onFocus}
    >
      {p.onToggle != null && (
        <button
          type="button"
          data-slot="row-twist"
          aria-label={p.expanded ? "Collapse" : "Expand"}
          aria-expanded={p.expanded}
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            p.onToggle!();
          }}
          onPointerDown={stopEvent}
          className="grid size-4 shrink-0 cursor-pointer place-items-center text-ink-2 transition-transform"
        >
          <ChevronRight
            aria-hidden="true"
            className={cn("size-3 transition-transform", p.expanded && "rotate-90")}
          />
        </button>
      )}
      {p.lead != null && (
        <span data-slot="row-lead" className="inline-flex shrink-0 items-center text-ink-2">
          {p.lead}
        </span>
      )}
      <div
        data-slot="row-label"
        className={cn("flex min-w-0 flex-col", p.metaFill ? "shrink-0" : "flex-1")}
      >
        {lines === 3 && p.eyebrow != null && (
          <span data-slot="row-eyebrow" className="truncate t-small text-ink-mute">
            {p.eyebrow}
          </span>
        )}
        <div data-slot="row-line" className="flex min-w-0 items-baseline gap-1.5">
          <span
            ref={titleRef}
            data-slot="row-title"
            className={cn("min-w-0", note ? "overflow-visible whitespace-normal" : "truncate")}
          >
            {p.label}
          </span>
          {p.aside != null && (
            <span data-slot="row-aside" className="shrink-0 truncate text-ink-2">
              {p.aside}
            </span>
          )}
        </div>
        {lines !== 1 && p.sub != null && (
          <div data-slot="row-sub" className="truncate t-small text-ink-2">
            {p.sub}
          </div>
        )}
      </div>
      {Boolean(p.damage) && (
        <span
          data-slot="row-damage"
          data-tone="alarm"
          className="inline-flex shrink-0 items-center gap-1 t-small"
        >
          <Flame aria-hidden="true" className="size-3 shrink-0" />
          <span className="max-w-36 truncate">{p.damage}</span>
        </span>
      )}
      {p.meta != null && (
        <div
          data-slot="row-meta"
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5",
            p.metaFill ? "flex-1" : "ml-auto shrink-0",
          )}
        >
          {p.meta}
        </div>
      )}
      {p.actions != null && (
        <div
          data-slot="row-actions"
          data-persistent={flag(p.persistentActions)}
          className="inline-flex shrink-0 items-center gap-0.5"
          onClick={stopEvent}
          onPointerDown={stopEvent}
          onKeyDown={stopEvent}
        >
          <ButtonKind value="quiet">
            <ButtonIcon value={null}>{p.actions}</ButtonIcon>
          </ButtonKind>
        </div>
      )}
    </div>
  );

  const withTip = (
    <TooltipHint content={joinTip(p.damage, p.refusal, p.title, cutTip)} side="left" keep>
      {inner}
    </TooltipHint>
  );
  if (p.band == null) return withTip;
  return (
    <div data-slot="row-wrap" className="flex min-w-0 flex-col">
      {withTip}
      <div data-slot="row-band" className="min-w-0">
        {p.band}
      </div>
    </div>
  );
}
