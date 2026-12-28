import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Copy } from "lucide-react";
import { Button } from "@pe/ui/write";
import { useShellLine } from "../line-scope";
import { useOpenRegisterRow } from "../register-rows";
import { glyph } from "./desk";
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

function toneColor(tone: ChronicleEvent["tone"]): string {
  switch (tone) {
    case "alarm":
      return "var(--alarm)";
    case "caution":
      return "var(--caution)";
    case "done":
      return "var(--done)";
    case "accent":
      return "var(--commit)";
    default:
      return "var(--ink-mute)";
  }
}

function laneLabel(lane: ChronicleLane): string {
  return LANE_META.find((item) => item.id === lane)?.label ?? lane;
}

function isNeedsYou(ev: ChronicleEvent): boolean {
  return ev.lane === "needs" || ev.unread || ev.tone === "alarm";
}

function findNearestEvent(
  events: readonly ChronicleEvent[],
  targetMs: number,
): ChronicleEvent | null {
  let best: ChronicleEvent | null = null;
  let bestDist = Infinity;
  for (const ev of events) {
    const dist = Math.abs(ev.at - targetMs);
    if (dist < bestDist) {
      bestDist = dist;
      best = ev;
    }
  }
  return best;
}

function ChronicleBand({
  events,
  now,
  mutedLanes,
  onToggleLane,
  playheadMs,
  onScrub,
  focusedId,
  onSelectEvent,
}: {
  events: readonly ChronicleEvent[];
  now: number;
  mutedLanes: ReadonlySet<ChronicleLane>;
  onToggleLane: (lane: ChronicleLane) => void;
  playheadMs: number | null;
  onScrub: (atMs: number | null) => void;
  focusedId: string | null;
  onSelectEvent: (event: ChronicleEvent) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [dragging, setDragging] = useState(false);
  const [hoverMs, setHoverMs] = useState<number | null>(null);
  const [hoverEvent, setHoverEvent] = useState<ChronicleEvent | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState(920);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = Math.floor(el.getBoundingClientRect().width);
      if (w >= 160) setMeasuredWidth(w);
    };
    update();
    const obs = new ResizeObserver(update);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const width = measuredWidth;
  const labelWidth = 92;
  const rightPad = 14;
  const trackWidth = Math.max(80, width - labelWidth - rightPad);
  const topPad = 20;
  const rowH = 20;
  const height = topPad + LANE_META.length * rowH + 8;

  const xOf = (at: number) => labelWidth + logX(at, now) * trackWidth;

  const clientToMs = (clientX: number) => {
    const svg = svgRef.current;
    if (!svg) return now;
    const rect = svg.getBoundingClientRect();
    const sx = ((clientX - rect.left) / Math.max(1, rect.width)) * width;
    const frac = (sx - labelWidth) / trackWidth;
    if (frac >= 0.985) return null;
    return timeFromLogX(frac, now);
  };

  const handlePointer = (clientX: number, commit: boolean) => {
    const ms = clientToMs(clientX);
    setHoverMs(ms ?? now);
    if (commit) onScrub(ms);
  };

  const counts = new Map<ChronicleLane, number>();
  for (const ev of events) counts.set(ev.lane, (counts.get(ev.lane) ?? 0) + 1);
  const playX = playheadMs === null ? xOf(now) : xOf(playheadMs);

  return (
    <div ref={wrapRef} style={{ width: "100%", minWidth: 0 }}>
      <svg
        ref={svgRef}
        className="db-band-svg"
        viewBox={`0 0 ${width} ${height}`}
        style={{ height }}
        onPointerDown={(e) => {
          const target = e.target as Element;
          if (target.closest("[data-lane-toggle]") || target.closest("[data-event-mark]")) return;
          setDragging(true);
          e.currentTarget.setPointerCapture(e.pointerId);
          handlePointer(e.clientX, true);
        }}
        onPointerMove={(e) => handlePointer(e.clientX, dragging)}
        onPointerUp={(e) => {
          if (!dragging) return;
          setDragging(false);
          e.currentTarget.releasePointerCapture(e.pointerId);
        }}
        onPointerLeave={() => {
          if (!dragging) setHoverMs(null);
          setHoverEvent(null);
        }}
        onDoubleClick={() => onScrub(null)}
      >
        {LOG_TICKS.map((tick) => {
          const tx = labelWidth + logX(now - tick.ageMs, now) * trackWidth;
          const isNow = tick.ageMs === 0;
          return (
            <g key={tick.label}>
              <line
                x1={tx}
                x2={tx}
                y1={topPad - 4}
                y2={height - 4}
                stroke={isNow ? "var(--ink)" : "var(--line)"}
                strokeWidth={isNow ? 1.5 : 1}
                strokeDasharray={isNow ? undefined : "2 3"}
              />
              <text
                x={tx}
                y={11}
                textAnchor={isNow ? "end" : "middle"}
                fill={isNow ? "var(--ink)" : "var(--ink-mute)"}
                fontSize={9.5}
                fontFamily="var(--font-mono)"
                fontWeight={isNow ? 700 : 400}
              >
                {tick.label}
              </text>
            </g>
          );
        })}

        {LANE_META.map((lane, i) => {
          const y = topPad + i * rowH;
          const cy = y + rowH / 2;
          const muted = mutedLanes.has(lane.id);
          const count = counts.get(lane.id) ?? 0;
          return (
            <g key={lane.id}>
              <line
                x1={labelWidth}
                x2={width - rightPad}
                y1={y + rowH}
                y2={y + rowH}
                stroke="var(--line)"
                strokeOpacity={0.5}
              />
              <g
                className="db-band-lane"
                data-lane-toggle=""
                data-off={muted || undefined}
                onClick={() => onToggleLane(lane.id)}
              >
                <rect x={0} y={y} width={labelWidth - 4} height={rowH} fill="transparent" />
                <text
                  x={4}
                  y={cy + 3.5}
                  fill="var(--ink)"
                  fontSize={10.5}
                  fontFamily="var(--font-mono)"
                >
                  {lane.short}
                </text>
                <text
                  x={labelWidth - 10}
                  y={cy + 3.5}
                  textAnchor="end"
                  fill="var(--ink-mute)"
                  fontSize={9.5}
                  fontFamily="var(--font-mono)"
                >
                  {count}
                </text>
              </g>
            </g>
          );
        })}

        {events.map((ev) => {
          const laneIdx = LANE_META.findIndex((l) => l.id === ev.lane);
          if (laneIdx < 0 || mutedLanes.has(ev.lane)) return null;
          const cy = topPad + laneIdx * rowH + rowH / 2;
          const x1 = xOf(ev.at);
          const x2 = xOf(ev.through);
          const span = Math.max(0, x2 - x1);
          const active = ev.id === focusedId;
          const color = toneColor(ev.tone);
          const isSync = ev.lane === "model" && ev.kindLabel.startsWith("Sync");

          return (
            <g
              key={ev.id}
              data-event-mark=""
              style={{ cursor: "pointer" }}
              onClick={(e) => {
                e.stopPropagation();
                onSelectEvent(ev);
              }}
              onPointerEnter={() => setHoverEvent(ev)}
            >
              {span > 3 ? (
                <rect
                  x={Math.min(x1, x2)}
                  y={cy - (active ? 5 : 3.5)}
                  width={Math.max(4, span)}
                  height={active ? 10 : 7}
                  rx={2}
                  fill={color}
                  fillOpacity={0.85}
                  stroke={active ? "var(--ink)" : color}
                  strokeWidth={active ? 1.5 : 0.6}
                />
              ) : isSync ? (
                <polygon
                  points={`${x1},${cy - 5.5} ${x1 + 5.5},${cy} ${x1},${cy + 5.5} ${x1 - 5.5},${cy}`}
                  fill={color}
                  stroke={active ? "var(--ink)" : "var(--page)"}
                  strokeWidth={active ? 1.5 : 1}
                />
              ) : (
                <circle
                  cx={x1}
                  cy={cy}
                  r={active ? 5 : ev.level === 1 ? 4 : 2.8}
                  fill={color}
                  fillOpacity={0.95}
                  stroke={active ? "var(--ink)" : "var(--page)"}
                  strokeWidth={active ? 1.5 : 0.8}
                />
              )}
            </g>
          );
        })}

        {hoverMs !== null && (
          <line
            x1={xOf(hoverMs)}
            x2={xOf(hoverMs)}
            y1={topPad - 4}
            y2={height - 4}
            stroke="var(--ink-mute)"
            strokeWidth={1}
            strokeDasharray="2 2"
            pointerEvents="none"
          />
        )}

        <g pointerEvents="none">
          <line
            x1={playX}
            x2={playX}
            y1={topPad - 6}
            y2={height - 2}
            stroke="var(--alarm)"
            strokeWidth={playheadMs === null ? 1.5 : 2}
          />
          <polygon
            points={`${playX - 4},${topPad - 6} ${playX + 4},${topPad - 6} ${playX},${topPad}`}
            fill="var(--alarm)"
          />
        </g>
      </svg>

      <div className="db-band-foot">
        <span className="db-mono">
          {hoverEvent
            ? `${fmtClock(hoverEvent.at)} · ${hoverEvent.kindLabel} — ${hoverEvent.title}`
            : hoverMs !== null
              ? `Cursor: ${fmtClock(hoverMs)} (${fmtRelative(hoverMs, now)}) · click or drag to jump`
              : playheadMs !== null
                ? `Scrubbed to ${fmtClock(playheadMs)} (${fmtRelative(playheadMs, now)})`
                : "Live NOW · click lane names to mute, click or drag band to scrub full history"}
        </span>
        {playheadMs !== null && (
          <button type="button" className="db-filter-quiet" onClick={() => onScrub(null)}>
            Snap to NOW
          </button>
        )}
      </div>
    </div>
  );
}

export function DeskBandView({
  revealed,
  workspace,
}: {
  revealed: string | null;
  workspace: ReactNode;
}) {
  const line = useShellLine();
  const openRegisterRow = useOpenRegisterRow();
  const { events, loading, error, now, reload } = useDeskChronicle(line.register);

  const [laneFilter, setLaneFilter] = useState<ChronicleLane | "all">("needs");
  const [mutedLanes, setMutedLanes] = useState<Set<ChronicleLane>>(() => new Set());
  const [query, setQuery] = useState("");
  const [playheadMs, setPlayheadMs] = useState<number | null>(null);
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingScrollId, setPendingScrollId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const ledgerRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!revealed) return;
    const match = events.find((ev) => ev.registerRow?.key === revealed);
    if (!match) return;
    setLaneFilter("all");
    setFocusedRowId(match.id);
    setExpandedId(match.id);
    setPlayheadMs(match.at);
    setPendingScrollId(match.id);
  }, [revealed, events]);

  const toggleLane = (lane: ChronicleLane) => {
    setMutedLanes((prev) => {
      const next = new Set(prev);
      if (next.has(lane)) next.delete(lane);
      else next.add(lane);
      return next;
    });
  };

  const needsCount = useMemo(() => events.filter(isNeedsYou).length, [events]);

  const unmutedEvents = useMemo(
    () => events.filter((ev) => !mutedLanes.has(ev.lane)),
    [events, mutedLanes],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return unmutedEvents.filter((ev) => {
      if (laneFilter === "needs") {
        if (!isNeedsYou(ev)) return false;
      } else if (laneFilter !== "all" && ev.lane !== laneFilter) {
        return false;
      }
      if (q) {
        const hay = `${ev.title} ${ev.subtitle} ${ev.kindLabel} ${ev.docName ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [unmutedEvents, laneFilter, query]);

  useEffect(() => {
    if (!pendingScrollId) return;
    const container = ledgerRef.current;
    if (!container) return;
    const row = container.querySelector<HTMLElement>(
      `[data-ledger-id="${CSS.escape(pendingScrollId)}"]`,
    );
    if (row) {
      row.scrollIntoView({ block: "center", behavior: "smooth" });
      setPendingScrollId(null);
    }
  }, [pendingScrollId, filtered]);

  const handleScrub = useCallback(
    (atMs: number | null) => {
      setPlayheadMs(atMs);
      if (atMs === null) {
        setFocusedRowId(null);
        return;
      }
      setLaneFilter("all");
      setQuery("");
      const nearest = findNearestEvent(unmutedEvents, atMs);
      if (nearest) {
        setFocusedRowId(nearest.id);
        setPendingScrollId(nearest.id);
      }
    },
    [unmutedEvents],
  );

  const handleSelectBandEvent = useCallback((ev: ChronicleEvent) => {
    setLaneFilter("all");
    setQuery("");
    setPlayheadMs(ev.at);
    setFocusedRowId(ev.id);
    setExpandedId(ev.id);
    setPendingScrollId(ev.id);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable
      ) {
        return;
      }
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (e.key !== "j" && e.key !== "k" && e.key !== "Enter") return;
      if (!filtered.length) return;
      const idx = filtered.findIndex((ev) => ev.id === focusedRowId);
      if (e.key === "j") {
        e.preventDefault();
        const next = filtered[Math.min(filtered.length - 1, idx + 1)]!;
        setFocusedRowId(next.id);
        setPlayheadMs(next.at);
        setPendingScrollId(next.id);
      } else if (e.key === "k") {
        e.preventDefault();
        const prev = filtered[Math.max(0, idx <= 0 ? 0 : idx - 1)]!;
        setFocusedRowId(prev.id);
        setPlayheadMs(prev.at);
        setPendingScrollId(prev.id);
      } else if (e.key === "Enter" && focusedRowId) {
        e.preventDefault();
        setExpandedId((cur) => (cur === focusedRowId ? null : focusedRowId));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [filtered, focusedRowId]);

  const secondaryFilters: readonly { id: ChronicleLane | "all"; label: string }[] = [
    { id: "all", label: "All" },
    { id: "pea", label: "Pea" },
    { id: "model", label: "Model" },
    { id: "work", label: "Work" },
    { id: "bluebeam", label: "Bluebeam" },
    { id: "people", label: "People" },
    { id: "apps", label: "Apps" },
  ];

  return (
    <div data-desk-band="">
      <div className="db-band-wrap">
        <ChronicleBand
          events={events}
          now={now}
          mutedLanes={mutedLanes}
          onToggleLane={toggleLane}
          playheadMs={playheadMs}
          onScrub={handleScrub}
          focusedId={focusedRowId}
          onSelectEvent={handleSelectBandEvent}
        />
      </div>

      <div className="db-body">
        <section ref={ledgerRef} className="db-ledger" aria-label="Activity and inbox">
          <div className="db-strip">
            <button
              type="button"
              className="db-filter-needs"
              aria-pressed={laneFilter === "needs"}
              data-band-active={laneFilter === "needs" || undefined}
              data-band-empty={needsCount === 0 || undefined}
              onClick={() => {
                setLaneFilter("needs");
                setPlayheadMs(null);
              }}
            >
              <span>Needs you</span>
              <span className="db-filter-count">{needsCount}</span>
            </button>

            <span className="db-filter-sep" aria-hidden="true" />

            <div className="db-chip-row">
              {secondaryFilters.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="db-filter-quiet"
                  aria-pressed={laneFilter === c.id}
                  data-band-active={laneFilter === c.id || undefined}
                  onClick={() => setLaneFilter(c.id)}
                >
                  {c.label}
                </button>
              ))}
            </div>

            <input
              ref={searchRef}
              className="db-search"
              type="search"
              placeholder="Search list… (/)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />

            <button type="button" className="db-filter-quiet" onClick={reload}>
              {loading ? "…" : "Refresh"}
            </button>
          </div>

          {error && (
            <div style={{ padding: "6px 10px", color: "var(--alarm)", fontSize: 12 }}>{error}</div>
          )}

          <table className="db-table">
            <thead>
              <tr>
                <th style={{ width: 66 }}>Time</th>
                <th>
                  {laneFilter === "needs"
                    ? `Needs you (${filtered.length})`
                    : laneFilter === "all"
                      ? `All history (${filtered.length})`
                      : `${laneLabel(laneFilter)} (${filtered.length})`}
                </th>
                <th style={{ width: 112 }}>Scope</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 && (
                <tr>
                  <td
                    colSpan={3}
                    className="db-mute"
                    style={{ padding: "22px 12px", textAlign: "center" }}
                  >
                    {laneFilter === "needs"
                      ? "All clear — nothing needs your attention. Click All or scrub the band above to browse history."
                      : "No events match this filter."}
                  </td>
                </tr>
              )}
              {filtered.map((ev) => {
                const selected = ev.id === focusedRowId;
                const expanded = ev.id === expandedId;
                return (
                  <Fragment key={ev.id}>
                    <tr
                      className="db-row"
                      data-ledger-id={ev.id}
                      data-row={ev.registerRow?.key}
                      data-band-selected={selected || undefined}
                      onClick={() => {
                        setFocusedRowId(ev.id);
                        setPlayheadMs(ev.at);
                        setExpandedId(expanded ? null : ev.id);
                      }}
                    >
                      <td className="db-mono db-mute" style={{ whiteSpace: "nowrap" }}>
                        <div>{fmtClock(ev.at)}</div>
                        <div style={{ fontSize: 10 }}>{fmtRelative(ev.at, now)}</div>
                      </td>
                      <td>
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            flexWrap: "wrap",
                          }}
                        >
                          <span className="db-tag" data-band-tone={ev.tone}>
                            {ev.kindLabel}
                          </span>
                          <span style={{ fontWeight: ev.level === 1 ? 600 : 400 }}>{ev.title}</span>
                        </div>
                        {ev.subtitle && (
                          <div className="db-mute" style={{ fontSize: 11, marginTop: 2 }}>
                            {ev.subtitle}
                          </div>
                        )}
                      </td>
                      <td
                        className="db-mono db-mute"
                        style={{
                          fontSize: 11,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {ev.docName ?? laneLabel(ev.lane)}
                      </td>
                    </tr>
                    {expanded && (
                      <tr>
                        <td colSpan={3} className="db-expand">
                          <div style={{ fontWeight: 600 }}>{ev.title}</div>
                          {ev.detail && (
                            <div
                              style={{
                                marginTop: 4,
                                whiteSpace: "pre-wrap",
                                wordBreak: "break-word",
                              }}
                            >
                              {ev.detail}
                            </div>
                          )}
                          <div className="db-mono db-mute" style={{ fontSize: 11, marginTop: 4 }}>
                            {new Date(ev.at).toLocaleString()}
                            {ev.through > ev.at
                              ? ` · duration ${fmtDuration(ev.through - ev.at)}`
                              : ""}
                          </div>
                          {(ev.registerRow || ev.detail) && (
                            <div
                              style={{
                                display: "flex",
                                gap: 6,
                                marginTop: 8,
                                alignItems: "center",
                              }}
                            >
                              {ev.registerRow && (
                                <Button
                                  kind="quiet"
                                  label={ev.title}
                                  refusal={ev.registerRow.refusal}
                                  onPress={() => openRegisterRow(ev.registerRow!)}
                                >
                                  Open in Tools
                                </Button>
                              )}
                              {ev.detail && (
                                <Button
                                  kind="quiet"
                                  icon={glyph(Copy)}
                                  iconOnly
                                  label={
                                    copiedKey === ev.id ? "Copied the details" : "Copy the details"
                                  }
                                  onPress={() =>
                                    void navigator.clipboard
                                      .writeText(ev.detail!)
                                      .then(() => setCopiedKey(ev.id))
                                  }
                                />
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </section>

        <aside className="db-dock" aria-label="Workspace">
          {workspace}
        </aside>
      </div>
    </div>
  );
}
