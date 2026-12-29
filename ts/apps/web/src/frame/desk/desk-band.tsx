import { useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, RefreshCw } from "lucide-react";
import { Button, Empty, Input } from "@pe/ui/write";
import { useShellLine } from "../line-scope";
import { useOpenRegisterRow } from "../register-rows";
import { glyph } from "../glyph";
import {
  LANE_META,
  LOG_TICKS,
  fmtClock,
  fmtDuration,
  fmtRelative,
  logX,
  timeFromLogX,
  useDeskChronicle,
  type ChronicleEvent,
  type ChronicleLane,
} from "./chronicle";
import "./desk-band.css";

const tone = {
  alarm: "alarm",
  caution: "caution",
  done: "done",
  accent: "commit",
  neutral: undefined,
};
const caption = (lane: ChronicleLane) => LANE_META.find((l) => l.id === lane)?.label;
const attention = (ev: ChronicleEvent) => ev.lane === "needs" || ev.unread || ev.tone === "alarm";
const track = 24;
const height = (LANE_META.length + 1) * track;

function ChronicleBand({
  events,
  now,
  muted,
  toggle,
  cursor,
  scrub,
  selected,
  pick,
}: {
  events: readonly ChronicleEvent[];
  now: number;
  muted: ReadonlySet<ChronicleLane>;
  toggle: (lane: ChronicleLane) => void;
  cursor: number | null;
  scrub: (at: number | null) => void;
  selected: string | null;
  pick: (ev: ChronicleEvent) => void;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const [mark, setMark] = useState<ChronicleEvent | null>(null);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => entry && setWidth(entry.contentRect.width));
    observer.observe(svg.current!);
    return () => observer.disconnect();
  }, []);
  const x = (ms: number) => logX(ms, now) * width;
  const pointer = (clientX: number, drag: boolean) => {
    const rect = svg.current!.getBoundingClientRect();
    const ms =
      clientX >= rect.right - 4 ? null : timeFromLogX((clientX - rect.left) / rect.width, now);
    setHover(ms ?? now);
    if (drag) scrub(ms);
  };
  const time = hover ?? cursor;
  const lanes = Map.groupBy(events, (event) => event.lane);
  lanes.set("needs", events.filter(attention));
  return (
    <div className="shrink-0 select-none border-b border-line px-3 py-1">
      <div className="flex items-start gap-2">
        <div className="flex flex-col">
          <div className="flex h-row items-center font-serif text-title">Activity</div>
          {LANE_META.map(({ id, label, short }) => (
            <Button
              key={id}
              kind="quiet"
              label={label}
              aria-checked={!muted.has(id)}
              role="checkbox"
              hint={muted.has(id) ? `Show ${label}` : `Mute ${label}`}
              onPress={() => toggle(id)}
            >
              <span
                className={
                  muted.has(id) ? "w-12 text-start text-ink-2 line-through" : "w-12 text-start"
                }
              >
                {short}
              </span>
              <span className="min-w-7 text-end font-mono text-ink-2">
                {lanes.get(id)?.length ?? 0}
              </span>
            </Button>
          ))}
        </div>
        <svg
          ref={svg}
          aria-label="Recent activity by time, with the newest events on the right"
          className="db-band-svg font-mono"
          height={height}
          onPointerDown={(e) => {
            if (e.button || (e.target as Element).closest("[data-event-mark]")) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            pointer(e.clientX, true);
          }}
          onPointerMove={(e) => pointer(e.clientX, e.currentTarget.hasPointerCapture(e.pointerId))}
          onPointerLeave={() => setHover(null)}
          onDoubleClick={() => scrub(null)}
        >
          {LOG_TICKS.map(({ label, ageMs }, index) => {
            const pos = x(now - ageMs);
            const next = LOG_TICKS[index + 1];
            return (
              <g key={label}>
                <line
                  x1={pos}
                  x2={pos}
                  y1={track}
                  y2={height}
                  stroke="var(--line)"
                  strokeDasharray="2 3"
                />
                {(!index || !next || (x(now - next.ageMs) - pos > 36 && pos > 45)) && (
                  <text
                    x={pos}
                    y={16}
                    textAnchor={!index ? "start" : next ? "middle" : "end"}
                    fill="var(--ink-2)"
                  >
                    {label}
                  </text>
                )}
              </g>
            );
          })}
          {LANE_META.map(({ id }, index) => {
            const y = track * (index + 1.5);
            return (
              <g key={id}>
                <line x2="100%" y1={y} y2={y} stroke="var(--line)" />
                {!muted.has(id) &&
                  lanes.get(id)?.map((ev) => {
                    if (ev.undated) return null;
                    const start = x(ev.at);
                    const span = x(ev.through) - start;
                    const active = selected === ev.id;
                    return (
                      <g
                        key={ev.id}
                        data-event-mark=""
                        data-tone={tone[ev.tone]}
                        fill="currentColor"
                        stroke={active ? "var(--ink)" : "var(--page)"}
                        strokeWidth={active ? 2 : 1}
                        transform={`translate(${start} ${y})`}
                        onClick={() => pick(ev)}
                        onPointerEnter={() => setMark(ev)}
                        onPointerLeave={() => setMark(null)}
                      >
                        {span > 3 ? (
                          <rect y={-4} width={span} height={8} rx={2} />
                        ) : ev.lane === "model" && ev.kindLabel.startsWith("Sync") ? (
                          <path d="M0 -6 6 0 0 6 -6 0Z" />
                        ) : (
                          <circle r={active ? 5 : ev.level === 1 ? 4 : 3} />
                        )}
                      </g>
                    );
                  })}
              </g>
            );
          })}
          <g pointerEvents="none">
            {hover !== null && (
              <line
                x1={x(hover)}
                x2={x(hover)}
                y1={track}
                y2={height}
                stroke="var(--ink-2)"
                strokeDasharray="2 2"
              />
            )}
            <g transform={`translate(${x(cursor ?? now)} ${track})`}>
              <line y2={height - track} stroke="var(--alarm)" strokeWidth={1.5} />
              <path d="M-4 -4H4L0 2Z" fill="var(--alarm)" />
            </g>
          </g>
        </svg>
      </div>
      <div className="flex min-h-row items-center gap-2 text-ink-2">
        <span className="min-w-0 flex-1 truncate">
          {mark
            ? `${fmtClock(mark.at)} · ${mark.kindLabel} · ${mark.title}`
            : time !== null
              ? `${new Date(time).toLocaleString()} · ${fmtRelative(time, now)}`
              : "Drag to browse history · Select a lane name to mute it"}
        </span>
        {cursor !== null && <Button kind="quiet" label="Back to now" onPress={() => scrub(null)} />}
      </div>
    </div>
  );
}

function Details({ event }: { event: ChronicleEvent }) {
  const open = useOpenRegisterRow();
  const [copy, setCopy] = useState("");
  const { registerRow, detail, at, through, undated, unsettled } = event;
  return (
    <div data-ground="recess" className="grid gap-1 border-b border-line px-3 py-2 wrap-anywhere">
      <div className="font-mono text-ink-2">
        {undated ? "Time unknown" : new Date(at).toLocaleString()}
        {unsettled ? " · End unknown" : through > at && ` · ${fmtDuration(through - at)}`}
      </div>
      {detail && <div className="whitespace-pre-wrap">{detail}</div>}
      {registerRow?.refusal && <div data-tone="caution">{registerRow.refusal}</div>}
      {(registerRow || detail) && (
        <div className="flex items-center gap-2">
          {registerRow && (
            <Button
              label={registerRow.url ? "Open in Tools" : "Mark read"}
              refusal={registerRow.refusal}
              onPress={() => open(registerRow)}
            />
          )}
          {detail && (
            <Button
              kind="quiet"
              icon={glyph(Copy)}
              label="Copy details"
              onPress={() =>
                void navigator.clipboard.writeText(detail).then(
                  () => setCopy("Copied"),
                  () => setCopy("Could not copy"),
                )
              }
            />
          )}
          {copy && <span role="status">{copy}</span>}
        </div>
      )}
    </div>
  );
}

type Filter = ChronicleLane | "all";

export function DeskBandView({
  visible,
  revealed,
  workspace,
}: {
  visible: boolean;
  revealed: string | null;
  workspace: ReactNode;
}) {
  const line = useShellLine();
  const { events, answered, reading, error, now, reload, truncated } = useDeskChronicle(
    line.register,
    visible,
  );
  const [lane, setLane] = useState<Filter | null>(null);
  const [muted, setMuted] = useState(new Set<ChronicleLane>());
  const [query, setQuery] = useState("");
  const [playhead, setPlayhead] = useState<{
    at: number | null;
    id?: string;
    expanded?: boolean;
  } | null>(null);
  const selected = playhead?.id ?? null;
  const ledger = useRef<HTMLElement>(null);
  const needs = events.filter(attention).length;
  const filter = lane ?? (needs ? "needs" : "all");
  const inbox = line.register ? needs : "…";
  const search = query.trim().toLowerCase();
  const filtered = events.filter((ev) => {
    if (
      filter === "needs"
        ? !attention(ev)
        : muted.has(ev.lane) || (filter !== "all" && ev.lane !== filter)
    )
      return false;
    return (
      !search ||
      [ev.title, ev.subtitle, ev.kindLabel, ev.docName].some((s) =>
        s?.toLowerCase().includes(search),
      )
    );
  });

  function show(ev: ChronicleEvent | undefined, at: number | null, details = false) {
    setLane("all");
    setQuery("");
    setPlayhead({ at, id: ev?.id, expanded: details });
  }
  function scrub(at: number | null) {
    let nearest: ChronicleEvent | undefined;
    if (at !== null) {
      for (const ev of events) {
        if (ev.undated || muted.has(ev.lane)) continue;
        if (!nearest || Math.abs(ev.at - at) < Math.abs(nearest.at - at)) nearest = ev;
      }
    }
    show(nearest, at);
    if (at === null) ledger.current?.scrollTo(0, 0);
  }
  function choose(next: Filter) {
    setLane(next);
    setPlayhead(null);
    setMuted((prev) => {
      const updated = new Set(prev);
      if (next === "all" || next === "needs") updated.clear();
      else updated.delete(next);
      return updated;
    });
    ledger.current?.scrollTo(0, 0);
  }
  const revealedEvent = revealed && events.find((ev) => ev.registerRow?.key === revealed);
  const revealedId = revealedEvent ? revealedEvent.id : null;
  useEffect(() => {
    if (!revealedEvent) return;
    setMuted(new Set());
    show(revealedEvent, revealedEvent.undated ? null : revealedEvent.at, true);
  }, [revealedId]);
  useEffect(() => {
    if (visible && selected)
      ledger.current
        ?.querySelector(`[data-ledger-id="${CSS.escape(selected)}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [visible, selected]);

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey)
        return;
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const item = target.closest<HTMLElement>("[data-ledger-id]");
      if (
        target !== document.body &&
        (!ledger.current?.contains(target) ||
          target.closest("input,textarea,select,[contenteditable]"))
      )
        return;
      if (e.key === "/") {
        e.preventDefault();
        ledger.current?.querySelector("input")?.focus();
        return;
      }
      if (e.key === "Escape" && playhead?.expanded && item) {
        e.preventDefault();
        setPlayhead({ ...playhead, expanded: false });
        return;
      }
      const step =
        e.key === "j" || e.key === "ArrowDown" ? 1 : e.key === "k" || e.key === "ArrowUp" ? -1 : 0;
      if (
        !step ||
        !filtered.length ||
        (!item &&
          target !== document.body &&
          target !== ledger.current &&
          (e.key === "ArrowDown" || e.key === "ArrowUp"))
      )
        return;
      const index = filtered.findIndex((ev) => ev.id === (item?.dataset.ledgerId ?? selected));
      const next = filtered[Math.min(filtered.length - 1, Math.max(0, index + step))]!;
      e.preventDefault();
      setPlayhead({ at: next.undated ? null : next.at, id: next.id });
      ledger.current
        ?.querySelector<HTMLElement>(`[data-ledger-id="${CSS.escape(next.id)}"]`)
        ?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, playhead, filtered]);

  const filters = [
    { id: "all" as const, short: "All" },
    ...LANE_META.filter(({ id }) => id !== "needs"),
  ];
  const current = filtered.find((ev) => ev.id === selected) ?? filtered[0];
  return (
    <div data-desk-band="" data-ground="page">
      <ChronicleBand
        {...{ events, now, muted, cursor: playhead?.at ?? null, scrub, selected }}
        toggle={(id) => {
          const next = new Set(muted);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          setMuted(next);
        }}
        pick={(ev) => {
          if (muted.has(ev.lane)) {
            const next = new Set(muted);
            next.delete(ev.lane);
            setMuted(next);
          }
          show(ev, ev.at, true);
        }}
      />
      <div className="db-body">
        <section ref={ledger} className="db-ledger" aria-label="Activity and inbox" data-scroll="">
          <div className="sticky top-0 border-b border-line" data-ground="page">
            <div className="flex flex-wrap items-center gap-1 px-2 py-1">
              <Button
                kind="quiet"
                label={`Needs you (${inbox})`}
                pressed={filter === "needs"}
                onPress={() => choose("needs")}
              >
                <span data-tone={needs ? "alarm" : undefined}>
                  Needs you <span className="font-mono">{inbox}</span>
                </span>
              </Button>
              {filters.map(({ id, short }) => (
                <Button
                  key={id}
                  kind="quiet"
                  label={short}
                  pressed={filter === id}
                  onPress={() => choose(id)}
                />
              ))}
              <div className="min-w-28 flex-1">
                <Input
                  type="search"
                  aria-label="Search activity"
                  aria-keyshortcuts="/"
                  placeholder="Search activity  /"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setPlayhead(null);
                    ledger.current?.scrollTo(0, 0);
                  }}
                />
              </div>
              <Button
                kind="quiet"
                label="Refresh"
                icon={glyph(RefreshCw)}
                iconOnly
                busy={reading}
                onPress={reload}
              />
            </div>
            {(reading || error || truncated) && (
              <div
                role="status"
                className="px-3 text-ink-2"
                data-tone={error ? "alarm" : undefined}
              >
                {error || (reading ? "Reading activity…" : "Showing recent activity only")}
              </div>
            )}
            <div className="db-columns py-1 text-ink-2" data-ground="recess">
              <span>Time</span>
              <span>
                {filter === "all" ? "Activity" : caption(filter)} · {filtered.length}
              </span>
              <span>Scope</span>
            </div>
          </div>
          {!filtered.length && answered && !error && (
            <div className="grid justify-items-center gap-2 p-4">
              <Empty
                story={events.length ? "filter" : "scope"}
                exit={events.length ? "Show all activity" : "Refresh to check again"}
              >
                {filter === "needs" && !line.register
                  ? "Inbox unavailable"
                  : filter === "needs" && !search
                    ? "Nothing needs your attention"
                    : events.length
                      ? "No matching activity"
                      : "No recent activity"}
              </Empty>
              {events.length > 0 && (
                <Button
                  label="Show all"
                  onPress={() => {
                    setQuery("");
                    choose("all");
                  }}
                />
              )}
            </div>
          )}
          {filtered.map((ev) => (
            <div key={ev.id} data-row={ev.registerRow?.key}>
              <button
                type="button"
                className="db-columns db-entry"
                data-ledger-id={ev.id}
                tabIndex={current === ev ? 0 : -1}
                aria-expanded={ev.id === selected && !!playhead?.expanded}
                data-band-selected={ev.id === selected || undefined}
                onClick={() => {
                  setPlayhead({
                    id: ev.id,
                    at: ev.undated ? null : ev.at,
                    expanded: ev.id !== selected || !playhead?.expanded,
                  });
                }}
              >
                <span className="font-mono text-ink-2">
                  {ev.undated ? (
                    "Unknown"
                  ) : (
                    <>
                      {fmtClock(ev.at)}
                      <br />
                      {fmtRelative(ev.at, now)}
                    </>
                  )}
                </span>
                <span className="min-w-0">
                  <span className="mr-2 font-mono" data-tone={tone[ev.tone]}>
                    {ev.kindLabel}
                  </span>
                  <span className={ev.level === 1 ? "font-strong" : undefined}>{ev.title}</span>
                  {ev.subtitle && <span className="block text-ink-2">{ev.subtitle}</span>}
                </span>
                <span className="font-mono text-ink-2">{ev.docName ?? caption(ev.lane)}</span>
              </button>
              {ev.id === selected && playhead?.expanded && <Details event={ev} />}
            </div>
          ))}
        </section>
        <aside className="db-dock" data-ground="recess" aria-label="Workspace" data-scroll="">
          {workspace}
        </aside>
      </div>
    </div>
  );
}
