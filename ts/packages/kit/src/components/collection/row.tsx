/**
 * Unified Row primitive (div mode for ListView/PlainList/Command/Notice, tr mode for Table)
 * and RowGroupHead shelf separator. Zero .dl-* classes; 100% tokenized data-slot hooks.
 */
import { ChevronRight, Flame } from "lucide-react";
import {
  useCallback,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type Ref as ReactRef,
} from "react";
import { cn } from "../../lib/utils";
import { elementKey, mention, useMention, type Ref } from "../lang/attention";
import { ButtonIcon, ButtonKind } from "../lang/button";
import { reachProps } from "../lang/reach";
import { useRevitTarget, type RevitElementReference } from "../lang/revit-target";
import { TooltipHint } from "../lang/tooltip";
import "./collection.css";

export interface RowState {
  stage?: "clean" | "edit" | "proposed";
  editBy?: "pea" | "human" | "unknown";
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

function stateAttrs(state: RowState) {
  const refused = state.refusal != null && state.refusal !== "";
  const damaged = state.damage != null && state.damage !== "";
  return {
    "data-stage": state.stage && state.stage !== "clean" ? state.stage : undefined,
    "data-edit-by": state.editBy,
    "data-cursor": state.cursor ? "" : undefined,
    "data-selected": state.selected ? "" : undefined,
    "data-active": state.active ? "" : undefined,
    "data-pending": state.pending ? "" : undefined,
    "data-failed": state.failed ? "" : undefined,
    "data-damage": damaged ? state.damage! : undefined,
    "aria-disabled": refused || undefined,
    "aria-description": refused ? state.refusal! : undefined,
    "aria-selected": state.selected ? true : undefined,
  };
}

function stopActionEvent(event: { stopPropagation(): void }) {
  event.stopPropagation();
}

export function Row(props: RowProps) {
  const mark = useMention();
  const target = useRevitTarget(props.revit, props.revitRefs);
  const subjectAttrs = props.subject
    ? mention(props.subject)
    : props.uniqueIds?.[0]
      ? mark(elementKey(props.uniqueIds[0]))
      : {};
  const shared = {
    ...reachProps(),
    ...subjectAttrs,
    ...target,
    ...stateAttrs(props),
  };

  if (props.as === "tr") {
    const {
      as: _as,
      children,
      className,
      title,
      stage: _s,
      editBy: _eb,
      cursor: _c,
      selected: _sel,
      active: _a,
      pending: _p,
      failed: _f,
      damage,
      refusal,
      subject: _sub,
      revit: _r,
      revitRefs: _rr,
      uniqueIds: _u,
      ...trRest
    } = props;
    const tip = [damage, refusal, title].filter(Boolean).join(" · ") || undefined;
    const rowEl = (
      <tr
        {...trRest}
        {...shared}
        data-row="tr"
        className={cn("t-small text-ink transition-colors", className)}
      >
        {children}
      </tr>
    );
    return tip ? <TooltipHint content={tip}>{rowEl}</TooltipHint> : rowEl;
  }

  return <DivRow {...props} shared={shared} />;
}

function DivRow({
  as: _as,
  lead,
  eyebrow,
  label,
  aside,
  sub,
  lines = 1,
  meta,
  actions,
  persistentActions,
  band,
  note,
  depth = 0,
  expanded,
  onToggle,
  title,
  className,
  stage: _s,
  editBy: _eb,
  cursor: _c,
  selected: _sel,
  active: _a,
  pending: _p,
  failed: _f,
  damage,
  refusal,
  subject: _sub,
  revit: _r,
  revitRefs: _rr,
  uniqueIds: _u,
  onClick,
  onPointerEnter,
  onFocus,
  style,
  shared,
  ...rest
}: RowDivProps & { shared: Record<string, unknown> }) {
  const titleRef = useRef<HTMLSpanElement | null>(null);
  const [cutTip, setCutTip] = useState<string | undefined>(undefined);

  const checkCut = useCallback(() => {
    const el = titleRef.current;
    if (!el || note) {
      setCutTip(undefined);
      return;
    }
    const text = el.textContent?.trim();
    setCutTip(text && el.scrollWidth > el.clientWidth + 1 ? text : undefined);
  }, [note]);

  const visualDepth = Math.min(4, Math.max(0, depth));
  const rowStyle = (
    visualDepth > 0 ? { ...style, "--row-depth": visualDepth } : style
  ) as CSSProperties;

  const tipContent = [damage, refusal, title, cutTip].filter(Boolean).join(" · ") || undefined;

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (refusal != null && refusal !== "") return;
    onClick?.(event);
  };

  const inner = (
    <div
      {...rest}
      {...shared}
      data-slot="row"
      data-note={note ? "" : undefined}
      data-depth={depth > 0 ? visualDepth : undefined}
      style={rowStyle}
      className={cn("t-small text-ink transition-colors", className)}
      onClick={handleClick}
      onPointerEnter={(event) => {
        checkCut();
        (shared.onPointerEnter as ((e: typeof event) => void) | undefined)?.(event);
        onPointerEnter?.(event);
      }}
      onFocus={(event) => {
        checkCut();
        (shared.onFocus as ((e: typeof event) => void) | undefined)?.(event);
        onFocus?.(event);
      }}
    >
      {onToggle != null ? (
        <button
          type="button"
          data-slot="row-twist"
          aria-label={expanded ? "Collapse" : "Expand"}
          aria-expanded={expanded}
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
          onPointerDown={stopActionEvent}
          className="grid size-4 shrink-0 cursor-pointer place-items-center text-ink-2 transition-transform"
        >
          <ChevronRight
            aria-hidden="true"
            className={cn("size-3 transition-transform", expanded && "rotate-90")}
          />
        </button>
      ) : null}

      {lead != null ? (
        <span data-slot="row-lead" className="inline-flex shrink-0 items-center text-ink-2">
          {lead}
        </span>
      ) : null}

      <div data-slot="row-label">
        {lines === 3 && eyebrow != null ? (
          <span data-slot="row-eyebrow" className="truncate t-small text-ink-mute">
            {eyebrow}
          </span>
        ) : null}

        <div data-slot="row-line">
          <span ref={titleRef} data-slot="row-title">
            {label}
          </span>
          {aside != null ? (
            <span data-slot="row-aside" className="shrink-0 truncate text-ink-2">
              {aside}
            </span>
          ) : null}
        </div>

        {lines !== 1 && sub != null ? (
          <div data-slot="row-sub" className="truncate t-small text-ink-2">
            {sub}
          </div>
        ) : null}
      </div>

      {damage != null && damage !== "" ? (
        <span
          data-slot="row-damage"
          data-tone="alarm"
          className="inline-flex shrink-0 items-center gap-1 t-small"
        >
          <Flame aria-hidden="true" className="size-3 shrink-0" />
          <span className="max-w-36 truncate">{damage}</span>
        </span>
      ) : null}

      {meta != null ? <div data-slot="row-meta">{meta}</div> : null}

      {actions != null ? (
        <div
          data-slot="row-actions"
          data-persistent={persistentActions ? "" : undefined}
          onClick={stopActionEvent}
          onPointerDown={stopActionEvent}
          onKeyDown={stopActionEvent}
        >
          <ButtonKind value="quiet">
            <ButtonIcon value={null}>{actions}</ButtonIcon>
          </ButtonKind>
        </div>
      ) : null}
    </div>
  );

  const withTip = (
    <TooltipHint content={tipContent} side="left" keep>
      {inner}
    </TooltipHint>
  );

  if (band == null) return withTip;
  return (
    <div data-slot="row-wrap" className="flex min-w-0 flex-col">
      {withTip}
      <div data-slot="row-band" className="min-w-0">
        {band}
      </div>
    </div>
  );
}

/** Non-collapsible group header or separator (shared by Command and static lists). */
export function RowGroupHead({
  label,
  count,
  className,
}: {
  label: string;
  count?: number;
  className?: string;
}) {
  if (!label.trim()) {
    return (
      <div role="separator" data-slot="row-sep" className={cn("my-1 hairline-t", className)} />
    );
  }
  return (
    <div
      role="presentation"
      data-slot="row-head"
      className={cn(
        "flex h-(--item-h) min-w-0 items-center gap-2 px-(--item-pad-x) t-small t-upper",
        className,
      )}
    >
      <span className="shrink-0 truncate">{label}</span>
      {count !== undefined ? (
        <span className="shrink-0 face-mono text-ink-mute">{count}</span>
      ) : null}
      <span data-slot="rule" aria-hidden="true" className="min-w-2 flex-1 hairline-t" />
    </div>
  );
}
