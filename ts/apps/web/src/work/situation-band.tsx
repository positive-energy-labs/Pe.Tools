/**
 * ADR 0027 rule 3: the Situation is one row. The route's context leads, one primary verb stands
 * framed (the rest one press away), the status line follows, and the Timeline closes the row. The row is a
 * grid of tracks no press resizes, so an outcome landing in a verb's slot moves nothing (S3).
 */
import type { ReactNode } from "react";
import { Redo2, Undo2 } from "lucide-react";
import type { WorkTimeline } from "@pe/host-contracts/agent";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button } from "@pe/ui/write";
import "./situation-band.css";

export function SituationBand({
  label = "Situation",
  context,
  verbs,
  alerts,
  timeline,
}: {
  label?: string;
  /** The Work revision and situation fields. */
  context: ReactNode;
  /** Declared order is the ranking: the first is the primary verb, the rest overflow. */
  verbs: readonly ReactNode[];
  /** Conflict, refusals and readiness: they interrupt, so they never overflow. */
  alerts: ReactNode;
  timeline?: ReactNode;
}) {
  const [primary, ...rest] = verbs;
  return (
    <section aria-label={label} data-slot="situation-band" className="pe-band">
      <div className="pe-band-row">
        <span className="flex min-w-0 items-center gap-2 overflow-hidden text-ink-2">
          {context}
        </span>
        {/* A named verb goes last: its outcome slot takes the rest of this track. */}
        <span className="flex min-w-0 items-center gap-1">
          {rest.length > 0 && (
            <Popover>
              <PopoverTrigger
                data-control="quiet"
                aria-label={`${rest.length} more verbs`}
                className="relative"
              >
                {`${rest.length} more verbs`}
              </PopoverTrigger>
              <PopoverContent aria-label="More verbs" side="bottom" align="start">
                <div className="grid gap-1">{rest}</div>
              </PopoverContent>
            </Popover>
          )}
          {primary}
        </span>
        <span className="flex min-w-0 items-center">{alerts}</span>
        {timeline}
      </div>
    </section>
  );
}

/** What the band's step controls read; the route's `useWorkTimeline` owns it. */
export interface TimelineOwner {
  timeline(): Pick<WorkTimeline, "undo" | "redo" | "refusal"> | null;
  timelineRefusal(): string | null;
  stepTimeline(direction: "undo" | "redo"): Promise<{ message: string } | null>;
}

const said = { undo: "undone", redo: "redone" } as const;

/**
 * Undo and redo as the write family's reserved commands (`--pe.work.undo|redo`), so a key, a press
 * and Pea share one busy and one outcome that the line can read. Their slots stack after both.
 */
export function TimelineButtons({ owner }: { owner: TimelineOwner }) {
  const timeline = owner.timeline();
  return (
    <span className="pe-steps">
      {(["undo", "redo"] as const).map((direction) => {
        const step = timeline?.[direction];
        const verb = direction === "undo" ? "Undo" : "Redo";
        return (
          <Button
            key={direction}
            name={`--pe.work.${direction}`}
            kind="quiet"
            iconOnly
            icon={
              direction === "undo" ? (
                <Undo2 aria-hidden size={16} />
              ) : (
                <Redo2 aria-hidden size={16} />
              )
            }
            label={step ? `${verb} ${step.label}` : verb}
            refusal={
              owner.timelineRefusal() ??
              timeline?.refusal[direction] ??
              (step ? null : `Nothing to ${direction}`)
            }
            act={async () => {
              const problem = await owner.stepTimeline(direction);
              return problem
                ? { kind: "refused", text: problem.message }
                : { kind: "ok", text: said[direction] };
            }}
          />
        );
      })}
    </span>
  );
}
