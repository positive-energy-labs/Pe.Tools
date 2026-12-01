import { mention, elementKey, useMention, type Ref } from "./attention";
import { reachProps } from "./reach";
import { useState, type CSSProperties, type ReactNode } from "react";
import { ChevronRight, Ellipsis, Flame } from "lucide-react";

import { tv } from "../../lib/tv";
import { ButtonIcon, ButtonKind } from "./button";
import { TooltipHint } from "./tooltip";
import { rowRevit, useRevitTarget, type RevitElementReference } from "./revit-target";
import type { StateCellProps } from "./cell-state";

import "./lang.css";

export const rowRecipe = tv({
  slots: {
    base: "dl-row",
    lead: "dl-row-lead",
    label: "dl-row-label",
    sub: "dl-row-sub",
    meta: "dl-row-meta",
    actions: "dl-row-actions",
  },
  variants: {
    lines: { 1: {}, 2: {}, 3: {} },
  },
  defaultVariants: { lines: 1 },
});

export interface RowState {
  stage?: StateCellProps["stage"];
  author?: StateCellProps["author"];
  /** Where the keyboard is. Not the selection. */
  cursor?: boolean;
  /** In the selected set. */
  selected?: boolean;
  checked?: boolean | "mixed";
  /** The open, current or bound item (the thread you are in, the level you are on). */
  active?: boolean;
  pending?: boolean;
  failed?: boolean;
  /** A blocking condition's name. Calm rows omit it; table rows say it in their hint. */
  damage?: string | null;
  /** Present, the row refuses picks and is greyed; the reason is its tooltip, not drawn text. */
  refusal?: string | null;
  /** The Revit elements the row stands for: right-click or BX shows them in Revit (the app's element menu). */
  revit?: readonly number[];
  /** The same elements' UniqueIds: the attention bus keys on these, never on `revit`. */
  uniqueIds?: readonly string[];
  /** Captured native references; the app verifies kind and expected identity before dispatch. */
  revitRefs?: readonly RevitElementReference[];
}

export type RowProps = RowState & {
  subject?: Ref;
  id?: string;
  role?: string;
  title?: string;
  tabIndex?: number;
  onKeyDown?: React.KeyboardEventHandler<HTMLElement>;
  onDoubleClick?: React.MouseEventHandler<HTMLElement>;
  onContextMenu?: React.MouseEventHandler<HTMLElement>;
  draggable?: boolean;
  onDragStart?: React.DragEventHandler<HTMLElement>;
  onDragEnd?: React.DragEventHandler<HTMLElement>;
  onDragEnter?: React.DragEventHandler<HTMLElement>;
  onDragLeave?: React.DragEventHandler<HTMLElement>;
  onDragOver?: React.DragEventHandler<HTMLElement>;
  onDrop?: React.DragEventHandler<HTMLElement>;
  onClick?: (event: React.MouseEvent<HTMLElement>) => void;
  onMouseMove?: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  "data-key"?: string;
  "data-index"?: number;
} & (
    | {
        as?: "div";
        lead?: ReactNode;
        label: ReactNode;
        /** One short fact after the title on its line, in ink-2 (mono when it is a key); it
         *  truncates before the title does. */
        aside?: ReactNode;
        /** A second line: only with `lines={2}`, which is two item heights. */
        sub?: ReactNode;
        lines?: 1 | 2 | 3;
        /** Target and time above a navigation item's title; three lines reserve one item height each. */
        eyebrow?: ReactNode;
        /** A short fact (count, type, state, shortcut, time): the trailing slot of the first line.
         * Explanatory prose belongs in the list's optional description, never repeated here. */
        meta?: ReactNode;
        /** A measure in the trailing slot fills the space after the title. */
        metaFill?: boolean;
        /** Row verbs (usually one menu): they take the meta slot in place on hover, keyboard
         *  focus or an open menu; without hover, a tap on the slot opens them. Never the pick. */
        actions?: ReactNode;
        /** Keep urgent row verbs and their labels in the trailing slot at rest. */
        persistentActions?: boolean;
        /** The row reads, it is not a choice (a sentence beside its fix, a field): its words wrap
         *  rather than cut, and what it holds takes the row's width. */
        note?: boolean;
        /** A measure below the row, inside its measured virtual extent. */
        band?: ReactNode;
        /** Semantic depth from zero; CSS caps the visual indent. */
        depth?: number;
        /** With `depth`: open or closed draws the chevron, absent is a leaf (its space is held). */
        expanded?: boolean;
        /** The chevron's press: open or close, never the pick. */
        onToggle?: () => void;
        children?: never;
      }
    | {
        as: "tr";
        children: ReactNode;
        className?: string;
        ref?: React.Ref<HTMLTableRowElement>;
      }
  );

const rowStateProps = (state: RowState) => ({
  "data-stage": state.stage,
  "data-edit-by": state.stage && state.stage !== "clean" ? (state.author ?? "unknown") : undefined,
  "data-cursor": state.cursor ? "" : undefined,
  "data-selected": state.selected ? "" : undefined,
  "data-active": state.active ? "" : undefined,
  "data-pending": state.pending ? "" : undefined,
  "data-failed": state.failed ? "" : undefined,
  "data-damage": state.damage || undefined,
  "aria-disabled": state.refusal ? true : undefined,
  ...(state.refusal == null ? {} : { "aria-description": state.refusal }),
  "aria-selected": state.selected === undefined ? undefined : state.selected,
  "aria-checked": state.checked,
});

export function Row(props: RowProps) {
  props = { ...props, revit: props.revit ?? rowRevit(undefined, props["data-key"]) };
  const { damage, refusal } = props;
  const mark = useMention();
  const shared = {
    ...reachProps(),
    ...(props.subject
      ? mention(props.subject)
      : mark(props.uniqueIds?.[0] == null ? null : elementKey(props.uniqueIds[0]))),
    id: props.id,
    role: props.role,
    onClick: refusal ? undefined : props.onClick,
    onMouseMove: props.onMouseMove,
    onMouseEnter: () => {
      props.onMouseEnter?.();
    },
    onMouseLeave: () => {
      props.onMouseLeave?.();
    },
    "data-key": props["data-key"],
    "data-index": props["data-index"],
    tabIndex: props.tabIndex,
    onKeyDown: props.onKeyDown,
    onDoubleClick: props.onDoubleClick,
    onContextMenu: props.onContextMenu,
    draggable: props.draggable,
    onDragStart: props.onDragStart,
    onDragEnd: props.onDragEnd,
    onDragEnter: props.onDragEnter,
    onDragLeave: props.onDragLeave,
    onDragOver: props.onDragOver,
    onDrop: props.onDrop,
    ...rowStateProps(props),
    ...useRevitTarget(props.revit, props.revitRefs),
  };
  if (props.as === "tr") {
    const slots = rowRecipe();
    return (
      <TooltipHint
        content={[damage, refusal ?? props.title].filter(Boolean).join(" · ") || undefined}
      >
        <tr
          {...shared}
          ref={props.ref}
          className={slots.base({ className: props.className })}
          data-row="tr"
        >
          {props.children}
        </tr>
      </TooltipHint>
    );
  }
  const row = <ListRow {...props} shared={shared} />;
  return props.band != null ? (
    <div data-list-row-band="">
      {row}
      {props.band}
    </div>
  ) : (
    row
  );
}

/** Truncated text is measured on reach and uses the row's existing hint. */
function ListRow({
  shared,
  ...props
}: Extract<RowProps, { as?: "div" }> & { shared: Record<string, unknown> }) {
  const [cut, setCut] = useState<string | null>(null);
  const measureCut = ({ currentTarget }: { currentTarget: HTMLElement }) => {
    const cutText = (selector: string) => {
      const el = currentTarget.querySelector<HTMLElement>(selector);
      return el && el.scrollWidth > el.clientWidth ? el.textContent : null;
    };
    setCut([cutText(".dl-row-title"), cutText(".dl-row-fact")].filter(Boolean).join(" · ") || null);
  };
  const slots = rowRecipe({ lines: props.lines ?? 1 });
  const fact =
    props.damage || props.meta != null ? (
      <span className="dl-row-fact">
        {props.damage ? (
          <span className="dl-row-damage">
            <Flame aria-hidden />
            <span>{props.damage}</span>
          </span>
        ) : null}
        {props.meta}
      </span>
    ) : null;
  const tree = props.depth !== undefined;
  return (
    // Beside the list, never above or below: a row's hint covered its neighbour row.
    <TooltipHint
      content={props.refusal ?? props.title ?? [props.damage, cut].filter(Boolean).join(" · ")}
      side="left"
      keep
    >
      <div
        {...shared}
        className={slots.base()}
        data-meta-fill={props.metaFill ? "" : undefined}
        data-lines={props.lines !== 1 ? props.lines : undefined}
        data-note={props.note ? "" : undefined}
        data-depth={tree ? props.depth : undefined}
        aria-level={tree ? props.depth! + 1 : undefined}
        aria-expanded={tree ? props.expanded : undefined}
        style={tree ? ({ "--depth": props.depth } as CSSProperties) : undefined}
        onPointerEnter={measureCut}
        onFocus={measureCut}
      >
        {tree ? (
          <span
            className="dl-row-twist"
            aria-hidden
            onClick={(event) => {
              if (props.expanded === undefined) return;
              event.stopPropagation();
              props.onToggle?.();
            }}
          >
            {props.expanded !== undefined ? <ChevronRight /> : null}
          </span>
        ) : null}
        {props.lead != null ? <span className={slots.lead()}>{props.lead}</span> : null}
        <span className={slots.label()}>
          {props.lines === 3 ? <span className="dl-row-eyebrow">{props.eyebrow}</span> : null}
          <span className="dl-row-line">
            <span className="dl-row-title">
              {props.label}
              {props.aside != null ? <span className="dl-row-aside">{props.aside}</span> : null}
            </span>
            {fact || props.actions != null ? (
              <span className={slots.meta()}>
                {fact}
                {props.actions != null ? (
                  <span
                    className={slots.actions()}
                    data-row-actions-persistent={props.persistentActions ? "" : undefined}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                    onKeyUp={(event) => event.stopPropagation()}
                  >
                    <ButtonIcon value={props.persistentActions ? null : Ellipsis}>
                      {props.actions}
                    </ButtonIcon>
                  </span>
                ) : null}
              </span>
            ) : null}
          </span>
          {props.lines !== 1 && props.sub != null ? (
            <span className={slots.sub()}>
              <ButtonKind value="quiet">{props.sub}</ButtonKind>
            </span>
          ) : null}
        </span>
      </div>
    </TooltipHint>
  );
}

/** A blank group label draws a separator; named groups use the sticky shelf head. */
export function RowGroupHead({ label, count }: { label: ReactNode; count?: number }) {
  if (typeof label === "string" && label.trim() === "")
    return <div className="dl-row-sep" role="separator" />;
  return (
    <div className="dl-row-head" role="presentation">
      <span>{label}</span>
      {count != null ? <span data-slot="count">{count}</span> : null}
      <span data-slot="rule" aria-hidden />
    </div>
  );
}
