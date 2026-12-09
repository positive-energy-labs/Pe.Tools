import { Fragment, type ReactNode } from "react";
import { X } from "lucide-react";

import type { Tone } from "../../lib/token";
import { tv } from "../../lib/tv";
import { elementKey, useMention } from "./attention";
import { Button } from "./button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "./hover-card";
import { reachProps } from "./reach";
import { useRevitTarget } from "./revit-target";
import { TooltipHint } from "./tooltip";

import "./lang.css";

export const chipRecipe = tv({
  slots: {
    base: "inline-flex h-[calc(var(--item-h)-4px)] max-w-[34ch] items-center gap-1 overflow-hidden whitespace-nowrap rounded-sm border border-line px-(--control-pad-x) t-small face-mono text-ink-2",
    label: "min-w-0 overflow-hidden text-ellipsis whitespace-nowrap",
    count: "text-ink-mute tabular-nums",
    remove:
      "veil grid size-3 cursor-pointer place-items-center border-0 bg-transparent text-ink-2 [&>svg]:size-[9px]",
    tag: "t-small tabular-nums",
  },
  variants: {
    state: {
      solid: {},
      seam: { base: "seam-border" },
    },
  },
  defaultVariants: { state: "solid" },
});

interface FactChipProps {
  revit?: readonly number[];
  uniqueIds?: readonly string[];
  children: ReactNode;
  tone?: Tone;
  dashed?: boolean;
  title: string;
}

/** A state fact, machine-measured, so mono. Not a control — it has no press. */
export function FactChip({ children, tone, dashed, title, revit, uniqueIds }: FactChipProps) {
  const target = useRevitTarget(revit);
  const mark = useMention();
  const { base, label } = chipRecipe({ state: dashed ? "seam" : "solid" });
  return (
    <TooltipHint content={title}>
      <span
        {...reachProps()}
        {...mark(uniqueIds?.[0] == null ? null : elementKey(uniqueIds[0]))}
        {...target}
        className={base()}
        data-tone={tone}
        data-surface="artifact"
        data-seam={dashed === true ? "" : undefined}
      >
        <span className={label()}>{children}</span>
      </span>
    </TooltipHint>
  );
}

interface NarrowChipProps {
  selected?: boolean;
  label: string;
  count?: number;
  onRemove: () => void;
  title: string;
  caution?: boolean;
  onEdit?: () => void;
  detail?: string;
}

/** A removable narrowing control. Same shell as a fact, one affordance more. */
export function NarrowChip({
  selected,
  label,
  count,
  onRemove,
  title,
  caution,
  onEdit,
  detail,
}: NarrowChipProps) {
  const slot = chipRecipe();
  const said = detail ? `${label} ${detail}` : label;
  return (
    <TooltipHint content={onEdit ? `${said} — ${title} (click to edit)` : `${said} — ${title}`}>
      <span
        className={slot.base()}
        data-selected={selected || undefined}
        data-tone={caution ? "caution" : undefined}
        data-surface="artifact"
      >
        {onEdit ? (
          <button
            type="button"
            className="flex min-w-0 cursor-pointer items-center gap-[5px]"
            aria-label={said}
            onClick={onEdit}
          >
            <span className={slot.label()}>{label}</span>
            {detail && <span className={slot.label({ class: "text-ink" })}>{detail}</span>}
          </button>
        ) : (
          <span className={slot.label()}>{said}</span>
        )}
        {count !== undefined && <span className={slot.count()}>{count}</span>}
        <button
          type="button"
          className={slot.remove()}
          onClick={onRemove}
          aria-label={`Remove the "${said}" narrowing`}
          title={`Remove the "${said}" narrowing — widens the view back out`}
        >
          <X />
        </button>
      </span>
    </TooltipHint>
  );
}

/** The small tag that names a state or an object: caption size in the body face, tabular numerals. */
export function Tag({ children }: { children: ReactNode }) {
  return <span className={chipRecipe().tag()}>{children}</span>;
}

interface MentionChipProps {
  label: string;
  kind: string;
  pointer: string;
  facts: Record<string, string | number | boolean | null>;
  takenAt: string;
  onRemove?: () => void;
}

/** An `@` mention: label and kind; hover inspects what the agent received. */
export function MentionChip({ label, kind, pointer, facts, takenAt, onRemove }: MentionChipProps) {
  const { base, label: name, count } = chipRecipe();
  const rows = Object.entries(facts).filter(([, value]) => value !== null && value !== "");
  return (
    <HoverCard>
      <HoverCardTrigger
        render={<span tabIndex={0} />}
        nativeButton={false}
        className={base({ class: "max-w-[48ch]" })}
        data-surface="artifact"
        aria-label={`@${label}, ${kind}`}
      >
        <span className={name()}>@{label}</span>
        <span className={count()}>{kind}</span>
        {onRemove ? <Button icon={X} label={`Remove @${label}`} onClick={onRemove} /> : null}
      </HoverCardTrigger>
      <HoverCardContent side="top" aria-label={`Details for ${label}`}>
        <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
          <span className="text-ink-2">what the agent received</span>
          <span className="face-mono break-all">{pointer}</span>
          {rows.map(([fact, value]) => (
            <Fragment key={fact}>
              <span className="text-ink-2">{fact}</span>
              <span className="face-mono break-words">{String(value)}</span>
            </Fragment>
          ))}
          <span className="text-ink-2">read</span>
          <time className="face-mono" dateTime={takenAt}>
            {new Date(takenAt).toLocaleString()}
          </time>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

interface FileChipProps {
  name: string;
  meta?: string;
  title: string;
  lead?: ReactNode;
  open?: () => void;
  onRemove?: () => void;
}

/** One file as a chip: optional lead, the name (a nav-out press when it opens), its size, remove. */
export function FileChip({ name, meta, title, lead, open, onRemove }: FileChipProps) {
  const { base, label, count } = chipRecipe();
  return (
    <TooltipHint content={title}>
      <span
        className={base({ class: lead ? "h-auto py-[3px]" : undefined })}
        data-surface="artifact"
      >
        {lead}
        {open ? (
          <Button kind="nav" direction="out" label={`Open ${name}`} onClick={open}>
            <span className={label()}>{name}</span>
          </Button>
        ) : (
          <span className={label()}>{name}</span>
        )}
        {meta ? <span className={count()}>{meta}</span> : null}
        {onRemove ? <Button icon={X} label={`Remove ${name}`} onClick={onRemove} /> : null}
      </span>
    </TooltipHint>
  );
}
