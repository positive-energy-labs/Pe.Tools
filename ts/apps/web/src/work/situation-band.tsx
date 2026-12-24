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
  context: ReactNode;
  verbs: readonly ReactNode[];
  alerts: ReactNode;
  timeline?: ReactNode;
}) {
  const shown = verbs.length > 2 ? 1 : 2;
  const [primary, second] = verbs.slice(0, shown);
  const rest = verbs.slice(shown);
  return (
    <section aria-label={label} className="pe-band">
      <div className="pe-band-row">
        <span className="flex min-w-0 items-center gap-2 overflow-hidden text-ink-2">
          {context}
        </span>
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
          {second}
          {primary}
        </span>
        <span className="flex min-w-0 items-center">{alerts}</span>
        {timeline}
      </div>
    </section>
  );
}

export interface TimelineOwner {
  timeline(): Pick<WorkTimeline, "undo" | "redo" | "refusal"> | null;
  timelineRefusal(): string | null;
  stepTimeline(direction: "undo" | "redo"): Promise<{ message: string } | null>;
}

const said = { undo: "undone", redo: "redone" } as const;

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
