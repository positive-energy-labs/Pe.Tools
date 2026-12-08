/**
 * An instrument welded to one edge of a frame: a cockpit gauge, not a badge. The top or bottom
 * edge carries a share as a rule that fills from the start; a side edge carries one pip per member.
 * It takes no flow space (it sits on the frame's border, so the frame must be positioned), and a
 * press opens its detail beside it. Consumers: Pea's composer (context window, subagents).
 */
import type { ReactNode } from "react";
import type { Tone } from "@pe/kit/lib/token";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import "@pe/kit/lang/lang.css";

const EDGE_HIT = {
  top: "inset-x-0 -top-[4px] h-[9px]",
  bottom: "inset-x-0 -bottom-[4px] h-[9px]",
  left: "inset-y-[6px] -left-[6px] w-[12px] flex-col gap-1",
  right: "inset-y-[6px] -right-[6px] w-[12px] flex-col gap-1",
} as const;

export type GaugePip = { key: string; tone?: Tone };

/** A share in [0, 1] past these marks reads as caution, then alarm: the frame is nearly full. */
const CAUTION = 0.75;
const ALARM = 0.9;

export function EdgeGauge({
  edge,
  share,
  pips,
  label,
  hint,
  open,
  onOpenChange,
  children,
}: {
  edge: "top" | "bottom" | "left" | "right";
  /** top/bottom: the measured share in [0, 1]; undefined draws the empty track (nothing measured). */
  share?: number;
  /** left/right: one pip per member, in order. */
  pips?: readonly GaugePip[];
  /** The gauge's name, which its detail popup also wears. */
  label: string;
  /** The reading in words, for the hover and the meter's value text. */
  hint: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The detail a press opens. */
  children: ReactNode;
}) {
  const level = share === undefined ? 0 : Math.min(1, Math.max(0, share));
  const tone = level >= ALARM ? "alarm" : level >= CAUTION ? "caution" : undefined;
  const across = edge === "top" || edge === "bottom";
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <TooltipHint content={hint}>
        <PopoverTrigger
          className={`absolute z-[2] flex cursor-pointer items-center justify-center border-0 bg-transparent p-0 ${EDGE_HIT[edge]}`}
          aria-label={`${label}: ${hint}`}
          data-edge-gauge={edge}
        >
          {across ? (
            <span
              className="relative h-[2px] w-full overflow-hidden bg-line"
              role="meter"
              aria-label={label}
              aria-valuemin={0}
              aria-valuemax={1}
              aria-valuenow={share === undefined ? undefined : level}
              aria-valuetext={hint}
            >
              <span
                className="absolute inset-y-0 left-0 bg-ink-2 data-tone:bg-current"
                data-tone={tone}
                style={{ width: `${level * 100}%` }}
              />
            </span>
          ) : (
            pips?.map(({ key, tone: pipTone }) => (
              <span
                key={key}
                className="size-[6px] flex-none border border-on bg-ink-2 data-tone:bg-current"
                data-tone={pipTone}
                aria-hidden
              />
            ))
          )}
        </PopoverTrigger>
      </TooltipHint>
      <PopoverContent
        side={edge === "bottom" ? "bottom" : "top"}
        aria-label={label}
        className="flex w-[min(18rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
