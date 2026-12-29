import { type ReactNode } from "react";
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
  PARAMETER_VALUES_ROUTE,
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
import { Hint } from "@pe/ui/overlay";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { useDeskDoor } from "#/frame/desk";
import { explicitPeClient } from "#/host/pe-client";
import { browserAddress } from "#/route/url";
import { crossingHref } from "./decision";
import { TimelineButtons, type TimelineOwner } from "./situation-band";
import { AlternativeDetail, atHref, SyncDetail } from "./timeline-detail";
import { useRead } from "./use-read";
import "./shell-timeline.css";

export function timelineDestination(
  target: ShellTimelineTarget,
  document: DocumentKey,
  pathname: string,
) {
  switch (target.kind) {
    case "run":
      return routeAddress("ops").link({ actionId: target.id }, { target: document });
    case "document":
      return routeAddress("chat").link({}, { target: target.document });
    case "point":
      return atHref(pathname, target.document, target.id);
    case "pin":
      return crossingHref(target.id);
    case "alternative":
    case "sync":
      return null;
    case "work": {
      const route =
        target.work.route === PARAMETER_VALUES_ROUTE
          ? pathname === routeAddress("schedules").path
            ? "schedules"
            : "families"
          : routeOf(target.work.route);
      const carry =
        target.work.binding === "document"
          ? { target: target.work.target, work: undefined }
          : { target: undefined, work: workKey(target.work) };
      return route ? routeAddress(route).link(undefined, carry) : null;
    }
  }
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const date = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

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
    case "service":
      return actor.service;
    case "anonymous":
      return "Anonymous";
    default:
      return "Actor unrecorded";
  }
}

export function timelineMarkLabel(event: ShellTimelineEvent, detailed = true) {
  const [, kind] = glyphs[event.kind];
  const target = event.target;
  const revision =
    target?.kind === "work" &&
    (target.work.route === PARAMETER_VALUES_ROUTE &&
    !event.label.toLowerCase().includes("parameter values")
      ? `Parameter values r${target.revision}`
      : `r${target.revision}`);
  return [
    !event.label.startsWith(kind) && kind,
    event.label,
    revision,
    detailed && actorLabel(event.actor),
    detailed && new Date(event.at).toLocaleString(),
    detailed && event.detail,
  ]
    .filter(Boolean)
    .join(" · ");
}

function HistoryEvents({ events }: { events: readonly ShellTimelineEvent[] }) {
  const pathname = browserAddress().pathname;
  let previousSync: string | null = null;
  return (
    <ol className="min-h-0 overflow-y-auto overscroll-contain">
      {events
        .map((event) => {
          const [Glyph, kind] = glyphs[event.kind];
          const target = event.target;
          const destination = target && timelineDestination(target, event.scope.document, pathname);
          const detail =
            target?.kind === "alternative" ? (
              <AlternativeDetail event={event} target={target} pathname={pathname} />
            ) : target?.kind === "sync" ? (
              <SyncDetail event={event} previous={previousSync} />
            ) : null;
          if (event.kind === "document-sync") previousSync = event.source.id;
          const label = timelineMarkLabel(event);
          const content = (
            <>
              <time
                className="font-mono text-small text-ink-2"
                dateTime={new Date(event.at).toISOString()}
              >
                {clock.format(event.at)}
                <br />
                {date.format(event.at)}
              </time>
              <Glyph aria-hidden size={14} />
              <span className="grid min-w-0">
                <span>{timelineMarkLabel(event, false)}</span>
                <span className="text-small text-ink-2">
                  {[event.actor && actorLabel(event.actor), event.detail]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
            </>
          );
          return (
            <li
              key={JSON.stringify([event.source, event.kind, event.at])}
              data-timeline="mark"
              data-event={event.kind}
              data-source={event.source.id}
              data-target={target?.kind}
            >
              {detail ? (
                <Popover>
                  <PopoverTrigger data-control="quiet" aria-label={label}>
                    {content}
                  </PopoverTrigger>
                  <PopoverContent aria-label={kind} side="left" align="start">
                    {detail}
                  </PopoverContent>
                </Popover>
              ) : destination ? (
                <a data-control="quiet" href={destination} aria-label={label}>
                  {content}
                </a>
              ) : (
                <span data-control="quiet">{content}</span>
              )}
            </li>
          );
        })
        .reverse()}
    </ol>
  );
}

export function ShellTimelineBand({
  document,
  owner,
  recorded,
}: {
  document: DocumentKey;
  owner: TimelineOwner;
  recorded?: ReactNode;
}) {
  const read = useRead<ShellTimeline>(
    SHELL_TIMELINE_READ,
    { document },
    { schema: shellTimelineSchema, client: explicitPeClient },
  );
  const desk = useDeskDoor();
  const events = read.data?.events ?? [];
  const latest = events.at(-1);
  const reason =
    read.error ??
    (latest ? null : read.status === "loading" ? "Reading history…" : "No activity yet");
  return (
    <section
      aria-label="Timeline"
      data-timeline="shell"
      className="flex min-w-0 items-center gap-1"
    >
      <Popover>
        <PopoverTrigger
          data-control="quiet"
          className="min-w-0 flex-1"
          aria-label="Document history"
        >
          <History aria-hidden size={14} className="shrink-0" />
          <span className="truncate">Document history</span>
          <span className="min-w-0 flex-1 truncate text-start text-small text-ink-2">
            {reason ??
              (latest && `${clock.format(latest.at)} · ${timelineMarkLabel(latest, false)}`)}
          </span>
        </PopoverTrigger>
        <PopoverContent
          aria-label="Document history"
          side="bottom"
          align="end"
          data-timeline="history"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-strong">Document history</span>
            {desk && (
              <PopoverClose data-control="quiet" onClick={() => desk.reveal()}>
                Machine history in Desk <ArrowUpRight aria-hidden size={14} />
              </PopoverClose>
            )}
          </div>
          {reason && <p role="status">{reason}</p>}
          <HistoryEvents events={events} />
        </PopoverContent>
      </Popover>
      <HistoryControls recorded={recorded} />
      <TimelineButtons owner={owner} />
    </section>
  );
}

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
