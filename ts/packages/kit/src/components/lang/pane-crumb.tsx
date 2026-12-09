import { Fragment, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { reachProps } from "./reach";
import { cn } from "../../lib/utils";

export interface CrumbSegment {
  kind: "scope" | "subject" | "selection";
  label: ReactNode;
  onPress?: () => void;
}

const SEGMENT: Record<CrumbSegment["kind"], string> = {
  scope: "min-w-0 shrink-[8] truncate text-ink-2",
  subject: "min-w-0 shrink truncate text-ink",
  selection: "min-w-[min(6ch,100%)] shrink-0 truncate font-semibold text-ink",
};

/** Scope › subject › selection breadcrumb rendered inside a picture pane's title. */
export function PaneCrumb({ segments }: { segments: readonly CrumbSegment[] }) {
  if (segments.length === 0) return null;
  return (
    <span
      data-slot="pane-crumb"
      role="group"
      aria-label="scope and selection"
      className="flex min-w-0 items-center gap-1"
    >
      {segments.map((seg, i) => (
        <Fragment key={seg.kind}>
          {i > 0 ? (
            <ChevronRight className="size-3 shrink-0 text-ink-mute" aria-hidden="true" />
          ) : null}
          {seg.onPress ? (
            <button
              type="button"
              data-crumb-segment={seg.kind}
              onClick={seg.onPress}
              {...reachProps()}
              className={cn(
                SEGMENT[seg.kind],
                "cursor-pointer rounded-control border-0 bg-transparent p-0 text-left hover:underline",
              )}
            >
              {seg.label}
            </button>
          ) : (
            <span data-crumb-segment={seg.kind} className={SEGMENT[seg.kind]}>
              {seg.label}
            </span>
          )}
        </Fragment>
      ))}
    </span>
  );
}
