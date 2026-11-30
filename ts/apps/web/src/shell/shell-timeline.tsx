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
import { isActiveRun } from "@pe/agent-contracts/pea-session";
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
} satisfies Record<Exclude<ShellTimelineEvent["kind"], "pea-run">, readonly [LucideIcon, string]>;
type PeaRun = Extract<ShellTimelineEvent, { kind: "pea-run" }>;
const peaGlyphs = {
  queued: [Clock, "Pea queued"],
  starting: [Play, "Pea starting"],
  running: [Play, "Pea running"],
  waiting: [Clock, "Pea waiting"],
  completed: [Circle, "Pea finished"],
  interrupted: [Pause, "Pea interrupted"],
  failed: [TriangleAlert, "Pea failed"],
  cancelled: [CircleStop, "Pea cancelled"],
  rolled_back: [RotateCcw, "Pea rewound"],
  unknown: [CircleHelp, "Pea status unknown"],
} satisfies Record<PeaRun["phase"], readonly [LucideIcon, string]>;
/** A run's span in words: the mark sits at its start. */
function runLength({ at, endedAt, phase }: PeaRun) {
  if (endedAt === null) return isActiveRun(phase) ? "still open" : "end unknown";
  const seconds = Math.max(0, Math.round((endedAt - at) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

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
  const [Glyph, kind] = event.kind === "pea-run" ? peaGlyphs[event.phase] : glyphs[event.kind];
  const target = event.target;
  const destination = target && timelineDestination(target, event.scope.document);
  const label = [
    kind,
    event.label === kind ? null : event.label,
    target?.kind === "work" ? `r${target.revision}` : null,
    actorLabel(event.actor),
    activityTime(event.at),
    event.kind === "pea-run" ? runLength(event) : null,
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
      data-phase={event.kind === "pea-run" ? event.phase : undefined}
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

function TimelineLanes({ events, now }: { events: readonly ShellTimelineEvent[]; now: number }) {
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
