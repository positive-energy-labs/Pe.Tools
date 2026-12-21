import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowRightLeft,
  RefreshCw,
  ArrowUpRight,
  Check,
  CircleDashed,
  CircleHelp,
  Crosshair,
  Diamond,
  FilePlus,
  FileX,
  GitBranch,
  GitMerge,
  History,
  Minus,
  Pencil,
  RotateCcw,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  routeAddress,
  routeOf,
  SHELL_TIMELINE_READ,
  shellTimelineSchema,
  workKey,
  type DocumentKey,
  type ShellTimeline,
  type ShellTimelineEvent,
  type ShellTimelineTarget,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { Hint } from "@pe/ui/overlay";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { explicitPeClient } from "#/host/pe-client";
import { browserAddress } from "#/route/url";
import { crossingHref } from "./decision";
import { TimelineButtons, type TimelineOwner } from "./situation-band";
import { AlternativeDetail, atHref, SyncDetail } from "./timeline-detail";
import { useRead } from "./use-read";
import "./shell-timeline.css";

const timelineHitWidth = 24;
const timelineOffset = (age: number, width: number) =>
  (width * Math.log1p(Math.max(0, age) / 10_000)) / Math.log1p(86_400_000 / 10_000);

function timelinePositions(events: readonly ShellTimelineEvent[], now: number, width = 360) {
  const right = { work: -timelineHitWidth, machine: -timelineHitWidth };
  const offsets = new Array<number>(events.length);
  for (const [reverseIndex, event] of [...events].reverse().entries()) {
    right[event.lane] = Math.max(
      timelineOffset(now - event.at, width),
      right[event.lane] + timelineHitWidth,
    );
    offsets[events.length - 1 - reverseIndex] = right[event.lane];
  }
  return offsets;
}

function timelineDestination(target: ShellTimelineTarget, document: DocumentKey, pathname: string) {
  switch (target.kind) {
    case "run":
      return routeAddress("ops").link({ actionId: target.id }, { target: document });
    case "document":
      return routeAddress("chat").link({}, { target: target.document });
    // A point opens here as it was sealed; a pin opens its crossing.
    case "point":
      return atHref(pathname, target.document, target.id);
    case "pin":
      return crossingHref(target.id);
    // These open their detail in place (`timeline-detail.tsx`): provenance, rejection, impact.
    case "alternative":
    case "sync":
      return null;
    case "work": {
      const route = routeOf(target.work.route);
      const carry =
        target.work.binding === "document"
          ? { target: target.work.target, work: undefined }
          : { target: undefined, work: workKey(target.work) };
      if (route) return routeAddress(route).link(undefined, carry);
      const path = routeManifest.find((entry) => entry.key === target.work.route)?.path;
      if (!path) return null;
      const search = new URLSearchParams();
      if (carry.target) search.set("target", carry.target);
      if (carry.work) search.set("work", carry.work);
      return search.size ? `${path}?${search}` : path;
    }
  }
}

function activityTime(at: number | string) {
  const date = new Date(at);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : "Time unavailable";
}

const glyphs = {
  "work-edit": [Pencil, "Work edited"],
  "work-restore": [RotateCcw, "Work restored"],
  "run-start": [ArrowUpRight, "Run started"],
  "run-succeeded": [Check, "Run succeeded"],
  "run-failed": [X, "Run failed"],
  "run-cancelled": [Minus, "Run cancelled"],
  "run-unknown": [CircleHelp, "Run outcome unknown"],
  "run-incomplete": [CircleDashed, "Run incomplete"],
  "document-opened": [FilePlus, "Document opened"],
  "document-closed": [FileX, "Document closed"],
  "document-moved": [ArrowRightLeft, "Document moved"],
  "document-sync": [RefreshCw, "Synchronized"],
  "history-point": [History, "History point"],
  "alternative-fork": [GitBranch, "Alternative forked"],
  "alternative-adopted": [GitMerge, "Work adopted"],
  "crossing-pin": [Crosshair, "Crossing pinned"],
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

/** The detail a mark opens in place, when its target has more to say than one address. */
function detailOf(event: ShellTimelineEvent, previousSync: string | null, pathname: string) {
  const target = event.target;
  if (target?.kind === "alternative")
    return <AlternativeDetail event={event} target={target} pathname={pathname} />;
  if (target?.kind === "sync") return <SyncDetail event={event} previous={previousSync} />;
  return null;
}

function Mark({
  event,
  offset,
  crowded,
  previousSync,
}: {
  event: ShellTimelineEvent;
  offset: number;
  crowded: boolean;
  /** The sync before this one in the window, for a sync mark's impact check. */
  previousSync: string | null;
}) {
  const [Glyph, kind] = glyphs[event.kind];
  const target = event.target;
  const pathname = browserAddress().pathname;
  const destination = target && timelineDestination(target, event.scope.document, pathname);
  const detail = detailOf(event, previousSync, pathname);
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
  const content = <Glyph aria-hidden size={14} />;
  // The frame's one HintHost opens `data-hint`; the label is the accessible name too.
  return (
    <span
      data-timeline="mark"
      style={{ right: offset }}
      data-event={event.kind}
      data-source={event.source.id}
      data-crowded={crowded || undefined}
      data-target={target?.kind}
    >
      {detail ? (
        <Popover>
          <PopoverTrigger aria-label={label} data-hint={label}>
            {content}
          </PopoverTrigger>
          <PopoverContent aria-label={kind} side="bottom" align="end">
            {detail}
          </PopoverContent>
        </Popover>
      ) : destination ? (
        <a href={destination} aria-label={label} data-hint={label}>
          {content}
        </a>
      ) : (
        <span role="img" tabIndex={0} aria-label={label} data-hint={label}>
          {content}
        </span>
      )}
    </span>
  );
}

const lanes = [
  ["work", "Work"],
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

function TimelineLanes({
  events,
  now,
  says,
}: {
  events: readonly ShellTimelineEvent[];
  now: number;
  says: string | null;
}) {
  const offsets = timelinePositions(events, now);
  const previousSyncs = events.reduce<{ last: string | null; of: (string | null)[] }>(
    (acc, event) => {
      acc.of.push(acc.last);
      if (event.kind === "document-sync") acc.last = event.source.id;
      return acc;
    },
    { last: null, of: [] },
  ).of;
  const width = Math.max(360, ...offsets) + timelineHitWidth;
  return (
    <div data-timeline="tape">
      <div data-timeline="labels" className="text-small text-ink-2">
        <span aria-hidden />
        {lanes.map(([lane, name]) => (
          <span key={lane}>{name}</span>
        ))}
      </div>
      <div data-timeline="scroll">
        <div data-timeline="track" style={{ minWidth: width }}>
          <div data-timeline="ticks" className="text-small text-ink-2">
            {ticks.map(([age, name]) => (
              <span key={age} style={{ right: timelineOffset(age, 360) }}>
                {name}
              </span>
            ))}
          </div>
          {lanes.map(([lane, name]) => (
            <div key={lane} data-timeline="lane" role="group" aria-label={name}>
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
                    previousSync={previousSyncs[index] ?? null}
                  />
                );
              })}
            </div>
          ))}
        </div>
      </div>
      {/* Over the tape, so its width never moves the row. */}
      {says && (
        <span role="status" data-timeline="says" className="text-small text-ink-2">
          {says}
        </span>
      )}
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
  // The whole tape, also at `?at=`: the point is a place on it, never a read of it at that point
  // (a point keeps only the answers it sealed, and the Timeline is not one).
  const read = useRead<ShellTimeline>(
    SHELL_TIMELINE_READ,
    { document },
    { schema: shellTimelineSchema, client: explicitPeClient },
  );
  const value = read.data ?? null;
  const reason = read.error ?? (read.status === "loading" && !value ? "Reading Timeline" : null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (value && !reason) setNow(Date.now());
  }, [value, reason]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const events = value?.events ?? emptyEvents;
  return (
    <section
      aria-label="Timeline"
      data-timeline="shell"
      className="flex min-w-0 items-center gap-1"
    >
      <TimelineLanes
        events={events}
        now={now}
        says={reason ?? (events.length ? null : "No activity yet")}
      />
      <HistoryControls recorded={recorded} />
      <TimelineButtons owner={owner} />
    </section>
  );
}

/** The route's recorded points, one press away. */
export function HistoryControls({ recorded }: { recorded?: ReactNode }) {
  if (!recorded) return null;
  return (
    <Popover>
      <Hint
        text="History"
        trigger={(t) => (
          <PopoverTrigger {...t} data-control="quiet" aria-label="History" className="relative">
            <span className="inline-flex items-center gap-1">
              <Diamond aria-hidden size={14} />
            </span>
          </PopoverTrigger>
        )}
      />
      <PopoverContent aria-label="Timeline controls" side="bottom" align="end">
        {recorded}
      </PopoverContent>
    </Popover>
  );
}
