/**
 * ADR 0027 rule 3: the Situation is one line. The route's name and context lead, one primary verb
 * stands framed, the rest wait in an overflow, and the Timeline closes the line.
 */
import { useSyncExternalStore, type ReactNode } from "react";
import { MoreHorizontal, Redo2, Undo2 } from "lucide-react";
import type { ActionStatus, WorkTimeline } from "@pe/host-contracts/agent";
import { Button, ButtonOutcome } from "@pe/kit/lang/button";
import { Popover, PopoverTrigger, SubjectPopoverContent } from "@pe/kit/lang/popover";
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
  /** Conflict, unaccepted edit, Stop and refusals: they interrupt, so they never overflow. */
  alerts: ReactNode;
  timeline?: ReactNode;
}) {
  const [primary, ...rest] = verbs;
  return (
    <section aria-label={label} data-slot="situation-band" data-surface="page">
      <span data-slot="situation-context">{context}</span>
      <span data-slot="situation-alerts">{alerts}</span>
      <span data-slot="situation-verbs">
        {primary}
        {rest.length > 0 && (
          <Popover>
            <PopoverTrigger aria-label={`${rest.length} more verbs`} data-slot="situation-more">
              <MoreHorizontal aria-hidden className="size-4" />
              {rest.length}
            </PopoverTrigger>
            <SubjectPopoverContent aria-label="More verbs">
              <span data-slot="situation-overflow">{rest}</span>
            </SubjectPopoverContent>
          </Popover>
        )}
      </span>
      {timeline}
    </section>
  );
}

interface PendingEditRow {
  readonly id: string;
  readonly label: string;
  readonly reason?: string | null;
  readonly status: string;
  readonly input: unknown;
}

type CommandStatusFrame =
  | { readonly kind: "ready"; readonly receipts: { readonly rows: readonly ActionStatus[] } }
  | { readonly kind: "receipt"; readonly receipt: ActionStatus }
  | { readonly kind: string };

export interface TimelineOwner {
  subscribe(listener: () => void): () => void;
  revision(): number;
  stepTimeline(direction: "undo" | "redo"): Promise<{ message: string } | null>;
  timelineRefusal(): string | null;
  pendingEdits(): readonly PendingEditRow[];
  discardIntent(id: string): void;
  commandStatuses(): {
    subscribe(deliver: (frame: CommandStatusFrame) => void, end: () => void): () => void;
  } | null;
  reviewProblem(id: string): string | null;
  stopCommand(id: string): Promise<unknown>;
  timeline(): Pick<WorkTimeline, "undo" | "redo" | "refusal"> | null;
}

export function TimelineButtons({ owner }: { owner: TimelineOwner }) {
  useSyncExternalStore(owner.subscribe, owner.revision, owner.revision);
  const timeline = owner.timeline();
  return (
    <>
      {(["undo", "redo"] as const).map((direction) => {
        const message = owner.reviewProblem(`work.${direction}`);
        return (
          <ButtonOutcome.Provider
            key={direction}
            value={message ? { kind: "refused", label: message } : null}
          >
            <Button
              kind="quiet"
              icon={direction === "undo" ? Undo2 : Redo2}
              label={
                timeline?.[direction]
                  ? `${direction === "undo" ? "Undo" : "Redo"} ${timeline[direction]!.label}`
                  : direction === "undo"
                    ? "Undo"
                    : "Redo"
              }
              refusal={
                owner.timelineRefusal() ??
                timeline?.refusal[direction] ??
                (timeline?.[direction] ? null : `Nothing to ${direction}`)
              }
              onPress={async () => {
                await owner.stepTimeline(direction);
              }}
            />
          </ButtonOutcome.Provider>
        );
      })}
    </>
  );
}
