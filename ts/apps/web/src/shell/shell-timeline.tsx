import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ArrowDownLeft,
  ArrowRightLeft,
  ArrowUpRight,
  Check,
  Circle,
  CircleDashed,
  CircleHelp,
  CircleStop,
  Clock,
  Diamond,
  FilePlus,
  FileX,
  MessageSquare,
  Minus,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { Popover, PopoverTrigger, SubjectPopoverContent } from "@pe/kit/lang/popover";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import {
  routeAddress,
  type ActionStatus,
  type DocumentKey,
  type ShellTimeline,
  type ShellTimelineEvent,
} from "@pe/agent-contracts";
import { PendingEdits } from "./pending-edits";
import { TimelineButtons, type TimelineOwner } from "./situation-band";
import {
  activityTime,
  openShellTimeline,
  timelineDestination,
  timelineHitWidth,
  timelineOffset,
  timelinePositions,
} from "./timeline";
import "./shell-timeline.css";

const glyphs = {
  "work-edit": [Pencil, "Work edited"],
  "work-restore": [RotateCcw, "Work restored"],
  "pea-prompt": [MessageSquare, "Prompt sent"],
  "pea-start": [Play, "Pea started"],
  "pea-wait": [Clock, "Pea waiting"],
  "pea-end": [Circle, "Pea finished"],
  "pea-error": [TriangleAlert, "Pea failed"],
  "pea-cancel": [CircleStop, "Pea cancelled"],
  "run-start": [ArrowUpRight, "Run started"],
  "run-held": [Pause, "Run held"],
  "run-resumed": [ArrowDownLeft, "Run resumed"],
  "run-succeeded": [Check, "Run succeeded"],
  "run-failed": [X, "Run failed"],
  "run-cancelled": [Minus, "Run cancelled"],
  "run-unknown": [CircleHelp, "Run outcome unknown"],
  "run-incomplete": [CircleDashed, "Run incomplete"],
  "document-opened": [FilePlus, "Document opened"],
  "document-closed": [FileX, "Document closed"],
  "document-moved": [ArrowRightLeft, "Document moved"],
} satisfies Record<ShellTimelineEvent["kind"], readonly [LucideIcon, string]>;

function actorLabel(actor: ShellTimelineEvent["actor"]) {
  switch (actor?.kind) {
    case "human":
      return actor.login ?? "Person";
    case "pea":
      return "Pea";
    case "external-mcp":
      return `MCP ? ${actor.label}`;
    case "page":
      return "Page";
    case "service":
      return actor.service;
    case "anonymous":
      return "Anonymous";
    default:
      return "Actor unrecorded";
  }
}

function Mark({
  event,
  offset,
  crowded,
}: {
  event: ShellTimelineEvent;
  offset: number;
  crowded: boolean;
}) {
  const [Glyph, kind] = glyphs[event.kind];
  const target = event.target;
  const destination = target && timelineDestination(target, event.scope.document);
  const label = [
    kind,
    event.label === kind ? null : event.label,
    target?.kind === "work" ? `r${target.revision}` : null,
    actorLabel(event.actor),
    activityTime(event.at),
    event.detail,
    crowded ? "Spaced for access" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const content = <Glyph aria-hidden className="size-3.5" />;
  return (
    <span
      data-slot="shell-timeline-mark"
      style={{ right: offset }}
      data-event={event.kind}
      data-crowded={crowded || undefined}
    >
      <TooltipHint content={label} side="bottom">
        {destination ? (
          <a href={destination} aria-label={label}>
            {content}
          </a>
        ) : (
          <span role="img" tabIndex={0} aria-label={label}>
            {content}
          </span>
        )}
      </TooltipHint>
    </span>
  );
}

const lanes = [
  ["work", "Work"],
  ["pea", "Pea"],
  ["machine", "Machine"],
] as const;
const ticks = [
  [86_400_000, "1 d"],
  [3_600_000, "1 h"],
  [600_000, "10 min"],
  [60_000, "1 min"],
  [0, "Now"],
] as const;
const emptyEvents: readonly ShellTimelineEvent[] = [];

export function TimelineLanes({
  events,
  now,
}: {
  events: readonly ShellTimelineEvent[];
  now: number;
}) {
  const offsets = timelinePositions(events, now);
  const width = Math.max(360, ...offsets) + timelineHitWidth;
  return (
    <div data-slot="shell-timeline-tape">
      <div data-slot="shell-timeline-labels" className="t-small text-ink-2">
        <span aria-hidden />
        {lanes.map(([lane, name]) => (
          <span key={lane}>{name}</span>
        ))}
      </div>
      <div data-slot="shell-timeline-scroll">
        <div data-slot="shell-timeline-track" style={{ minWidth: width }}>
          <div data-slot="shell-timeline-ticks" className="t-small text-ink-2">
            {ticks.map(([age, name]) => (
              <span key={age} style={{ right: timelineOffset(age, 360) }}>
                {name}
              </span>
            ))}
          </div>
          {lanes.map(([lane, name]) => (
            <div key={lane} data-slot="shell-timeline-lane" role="group" aria-label={name}>
              {events.map((event, index) => {
                if (event.lane !== lane) return null;
                const scaled = timelineOffset(now - event.at, 360);
                const offset = offsets[index] ?? scaled;
                return (
                  <Mark
                    key={JSON.stringify([event.source, event.kind, event.scope, event.at])}
                    event={event}
                    offset={offset}
                    crowded={offset > scaled + 1}
                  />
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The key retires retained bytes immediately when the Place admits a different document. */
export function ShellTimelineBand({
  document,
  owner,
  recorded,
}: {
  document: DocumentKey;
  owner: TimelineOwner;
  recorded?: ReactNode;
}) {
  const [{ value, reason }, setReading] = useState<{
    value: ShellTimeline | null;
    reason: string | null;
  }>({
    value: null,
    reason: "Reading Timeline",
  });
  const [now, setNow] = useState(Date.now);
  useEffect(
    () =>
      openShellTimeline(document, (value, reason) => {
        setReading({ value, reason });
        if (!reason) setNow(Date.now());
      }),
    [document],
  );
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const events = value?.events ?? emptyEvents;
  return (
    <section aria-label="Timeline" data-slot="shell-timeline">
      <TimelineLanes events={events} now={now} />
      <div data-slot="shell-timeline-controls">
        {(reason || !events.length) && (
          <TooltipHint content={reason}>
            <span role="status" tabIndex={reason ? 0 : undefined} className="t-small text-ink-2">
              {reason ?? "No activity yet"}
            </span>
          </TooltipHint>
        )}
        <TimelineButtons owner={owner} />
        <HistoryControls owner={owner} document={document} recorded={recorded} />
      </div>
    </section>
  );
}

function stoppable(status: ActionStatus) {
  return (
    status.outcome?.state === "outcome-unknown" ||
    (status.state === "running" && !status.cancellationRequested)
  );
}

export function HistoryControls({
  owner,
  document,
  recorded,
}: {
  owner: TimelineOwner;
  document: DocumentKey | null;
  recorded?: ReactNode;
}) {
  useSyncExternalStore(owner.subscribe, owner.revision, owner.revision);
  const [commands, setCommands] = useState<ReadonlyMap<string, ActionStatus>>(() => new Map());
  useEffect(
    () =>
      owner.commandStatuses()?.subscribe(
        (frame) => {
          if (frame.kind === "ready") {
            setCommands(
              new Map(frame.receipts.rows.filter(stoppable).map((status) => [status.id, status])),
            );
          } else if (frame.kind === "receipt") {
            const { receipt } = frame;
            setCommands((prior) => {
              if (stoppable(receipt)) return new Map(prior).set(receipt.id, receipt);
              if (!prior.has(receipt.id)) return prior;
              const next = new Map(prior);
              next.delete(receipt.id);
              return next;
            });
          } else {
            setCommands(new Map());
          }
        },
        () => setCommands(new Map()),
      ),
    [owner, document],
  );
  if (!recorded && !commands.size && !owner.pendingEdits().length) return null;
  return (
    <Popover>
      <PopoverTrigger aria-label="Timeline controls">
        <Diamond aria-hidden className="size-3.5" /> History
      </PopoverTrigger>
      <SubjectPopoverContent
        aria-label="Timeline controls"
        className="max-h-(--available-height) overflow-y-auto p-(--gutter)"
      >
        {recorded}
        <PendingEdits owner={owner} />
        {[...commands.values()].map(({ id, key }) => (
          <div key={id} className="flex items-center justify-between gap-(--gutter)">
            <a href={routeAddress("ops").link({ actionId: id }, { target: document ?? undefined })}>
              {key}
            </a>
            <Button
              label="Stop command"
              onPress={async () => {
                await owner.stopCommand(id);
              }}
            >
              Stop
            </Button>
          </div>
        ))}
      </SubjectPopoverContent>
    </Popover>
  );
}
