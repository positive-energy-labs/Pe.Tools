/**
 * An instrument welded to one edge of a frame: a cockpit gauge, not a badge. The top or bottom
 * edge carries a share as a rule that fills from the start; a side edge carries one pip per member.
 * It takes no flow space (it sits on the frame's border, so the frame must be positioned), and a
 * press opens its detail beside it. Consumers: Pea's composer (context window, subagents).
 */
import type { ReactNode } from "react";
import type { Tone } from "../../lib/token";
import { tv } from "../../lib/tv";
import { Popover, PopoverTrigger } from "./popover-internal";
import { PopupFrame } from "./list-popup";
import { TooltipHint } from "./tooltip";
import "./lang.css";

const recipe = tv({
  slots: {
    hit: "absolute z-[2] flex cursor-pointer items-center justify-center border-0 bg-transparent p-0",
    track: "relative h-[2px] w-full overflow-hidden bg-line",
    fill: "absolute inset-y-0 left-0 bg-ink-2 data-tone:bg-current",
    pip: "size-[6px] flex-none border border-on bg-ink-2 data-tone:bg-current",
  },
  variants: {
    edge: {
      top: { hit: "inset-x-0 -top-[4px] h-[9px]" },
      bottom: { hit: "inset-x-0 -bottom-[4px] h-[9px]" },
      left: { hit: "inset-y-[6px] -left-[6px] w-[12px] flex-col gap-1" },
      right: { hit: "inset-y-[6px] -right-[6px] w-[12px] flex-col gap-1" },
    },
  },
});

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
  const { hit, track, fill, pip } = recipe({ edge });
  const level = share === undefined ? 0 : Math.min(1, Math.max(0, share));
  const tone = level >= ALARM ? "alarm" : level >= CAUTION ? "caution" : undefined;
  const across = edge === "top" || edge === "bottom";
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <TooltipHint content={hint}>
        <PopoverTrigger className={hit()} aria-label={`${label}: ${hint}`} data-edge-gauge={edge}>
          {across ? (
            <span
              className={track()}
              role="meter"
              aria-label={label}
              aria-valuemin={0}
              aria-valuemax={1}
              aria-valuenow={share === undefined ? undefined : level}
              aria-valuetext={hint}
            >
              <span className={fill()} data-tone={tone} style={{ width: `${level * 100}%` }} />
            </span>
          ) : (
            pips?.map(({ key, tone }) => (
              <span key={key} className={pip()} data-tone={tone} aria-hidden />
            ))
          )}
        </PopoverTrigger>
      </TooltipHint>
      <PopupFrame side={edge === "bottom" ? "bottom" : "top"} label={label} purpose="menu">
        {children}
      </PopupFrame>
    </Popover>
  );
}
