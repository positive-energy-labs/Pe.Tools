import { useRef, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { reachProps } from "./reach";
import { TooltipHint } from "./tooltip";
import { teachText, useTeach } from "./use-teach";

import "./lang.css";

export function Switcher<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: ReadonlyArray<{ value: T; label: ReactNode; title: string; disabled?: boolean }>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
}) {
  const host = useRef<HTMLSpanElement>(null);
  useTeach(
    {
      kind: "modes",
      label: ariaLabel,
      options: options.map((option) => ({
        key: option.value,
        label: teachText(option.label),
        says: option.title,
        active: option.value === value,
        disabled: option.disabled,
      })),
    },
    true,
    host,
  );
  return (
    <span
      ref={host}
      role="group"
      aria-label={ariaLabel}
      data-control-frame=""
      className="inline-flex min-h-(--control-h) max-w-full shrink-0 items-stretch overflow-hidden rounded-control border border-line bg-line/20 transition-colors"
    >
      {options.map((option) => {
        const active = value === option.value;
        return (
          <TooltipHint content={option.title} key={option.value}>
            <button
              {...reachProps()}
              type="button"
              onClick={() => onChange(option.value)}
              disabled={option.disabled}
              aria-pressed={active}
              data-on={active ? "" : undefined}
              className={cn(
                "veil min-w-0 cursor-pointer truncate border-0 bg-transparent px-(--control-pad-x) t-small text-ink-2",
                active && "on-select font-semibold text-ink",
                option.disabled && "cursor-not-allowed italic text-ink-mute",
              )}
            >
              {option.label}
            </button>
          </TooltipHint>
        );
      })}
    </span>
  );
}
