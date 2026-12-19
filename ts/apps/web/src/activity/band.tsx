/**
 * The activity band: one axis over one local window, a lane group per observer (person, model, work,
 * Pea, machine, resources) and lines that cross every lane (synchronizes, the cursor, the selection).
 * It draws only what the one dated read returned: original intervals clipped to the view, points as
 * points, the attention partition apart from the Tray rows it came from, and nothing past `asOfMs`.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Empty } from "@pe/ui/write";
import {
  clockIn,
  documentName,
  isoUtc,
  LANE_TITLES,
  LANES,
  lengthOf,
  markOf,
  offsetIn,
  repeatedAt,
  ticksOf,
  timeOrder,
  tracksOf,
  type Lane,
  type Mark,
  type Track,
} from "./model";
import type { ActivityAnswer, ActivityRow, ActivityWindow } from "#/work/use-activity";
import "./band.css";

/** The widest track the band lays out (Chromium's layout limit is far above this). */
const MAX_TRACK_PX = 6_000_000;
/** Point marks closer than this share one drawn mark with a count. */
const BUCKET_PX = 3;

type Row =
  | { kind: "track"; track: Track; laneStart: boolean }
  | { kind: "empty"; lane: Lane; says: string; laneStart: true }
  | { kind: "note"; lane: Lane; says: string; laneStart: false };

function rowsOf(marks: readonly Mark[], answer: ActivityAnswer, window: ActivityWindow): Row[] {
  const tracks = tracksOf(marks, window);
  return LANES.flatMap((lane): Row[] => {
    const mine = tracks.filter((t) => t.lane === lane);
    // Pea's receipts are moments; how long a run lasted is a separate limit, said even beside them.
    const runs = lane === "pea" && answer.coverage.peaRuns === "unavailable";
    if (mine.length)
      return [
        ...mine.map((track, i): Row => ({ kind: "track", track, laneStart: i === 0 })),
        ...(runs
          ? [
              {
                kind: "note",
                lane,
                says: "How long Pea ran is not recorded",
                laneStart: false,
              } as const,
            ]
          : []),
      ];
    const says =
      lane === "resources"
        ? "Memory, CPU and storage are not recorded yet"
        : runs
          ? "No Pea actions here. How long Pea ran is not recorded"
          : "Nothing recorded in this window";
    return [{ kind: "empty", lane, says, laneStart: true }];
  });
}

/** Drawn marks per track: spans as they are, points that land within `BUCKET_PX` folded together. */
function drawnOf(track: Track, x: (ms: number) => number) {
  const out: { mark: Mark; members: readonly Mark[] }[] = [];
  let bucket: Mark[] = [];
  let bucketX = -Infinity;
  const flush = () => {
    if (bucket.length) out.push({ mark: bucket[0]!, members: bucket });
    bucket = [];
  };
  for (const mark of track.marks) {
    if (mark.kind === "span") {
      out.push({ mark, members: [mark] });
      continue;
    }
    const at = x(mark.from);
    if (bucket.length && at - bucketX < BUCKET_PX && bucket[0]!.tone === mark.tone)
      bucket.push(mark);
    else {
      flush();
      bucket = [mark];
      bucketX = at;
    }
  }
  flush();
  return out;
}

/** What was on record at the same time in the other lanes. */
function coincidentOf(marks: readonly Mark[], sel: Mark): Mark[] {
  return marks.filter((m) => {
    if (m === sel) return false;
    if (sel.kind === "span" && sel.to > sel.from)
      return m.kind === "span"
        ? m.from < sel.to && m.to > sel.from
        : m.from >= sel.from && m.from < sel.to;
    return m.kind === "span" ? m.from <= sel.from && sel.from < m.to : m.from === sel.from;
  });
}

export interface BandProps {
  readonly window: ActivityWindow;
  readonly answer: ActivityAnswer;
  readonly selected: string | null;
  readonly select: (mark: string | null) => void;
}

export function Band({ window, answer, selected, select }: BandProps) {
  const marks = useMemo(
    () => answer.rows.map((row) => markOf(row, window, answer.asOfMs)),
    [answer, window],
  );
  const ordered = useMemo(() => timeOrder(marks), [marks]);
  const byId = useMemo(() => new Map(marks.map((m) => [m.id, m])), [marks]);
  const rows = useMemo(() => rowsOf(marks, answer, window), [marks, answer, window]);
  const trackTitle = useMemo(() => {
    const titles = new Map(
      rows.flatMap((r) =>
        r.kind === "track" ? [[`${r.track.lane}/${r.track.name}`, r.track.title]] : [],
      ),
    );
    return (m: Mark) => titles.get(`${m.lane}/${m.track}`) ?? m.track;
  }, [rows]);
  const selection = selected ? (byId.get(selected) ?? null) : null;
  const coincident = useMemo(
    () => new Set(selection ? coincidentOf(marks, selection).map((m) => m.id) : []),
    [marks, selection],
  );

  const scroller = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [viewPx, setViewPx] = useState(800);
  const [scrollX, setScrollX] = useState(0);
  /** One monospace character's width, measured, so tick labels thin out before they collide. */
  const [charPx, setCharPx] = useState(7.2);
  const ruler = useRef<HTMLSpanElement>(null);
  const [zoom, setZoom] = useState(1);
  /** Where the pointer is (`ms`, `viewX`) and what the readout says: over empty space the
   *  coordinate's time; over a point its recorded time, never the pixel's; over a span a time
   *  inside the span. */
  const [cursor, setCursor] = useState<{
    ms: number;
    at: number;
    label: string | null;
    viewX: number;
  } | null>(null);
  const pending = useRef<{ ms: number; left: number } | null>(null);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width ?? 0;
      if (width > 0) setViewPx(width);
    });
    observer.observe(el);
    const width = ruler.current?.getBoundingClientRect().width;
    if (width) setCharPx(width / 10);
    return () => observer.disconnect();
  }, []);

  const span = window.toMs - window.fromMs;
  const trackPx = Math.min(MAX_TRACK_PX, Math.max(viewPx, viewPx * zoom));
  const pxPerMs = trackPx / span;
  const x = (ms: number) => (ms - window.fromMs) * pxPerMs;
  // Ticks for the visible stretch and a viewport either side, never the whole window at depth.
  const seenFrom = Math.max(
    window.fromMs,
    Math.floor(window.fromMs + (scrollX - viewPx) / pxPerMs),
  );
  const seenTo = Math.min(window.toMs, Math.ceil(window.fromMs + (scrollX + 2 * viewPx) / pxPerMs));
  const ticks = useMemo(() => {
    const all = ticksOf(seenFrom, seenTo, window.zone, pxPerMs);
    // Every tick keeps its grid line; a label shows only where it clears the last shown one.
    let clear = -Infinity;
    return all.map((t) => {
      const at = (t.ms - window.fromMs) * pxPerMs;
      const shown = at >= clear;
      if (shown) clear = at + t.label.length * charPx + 14;
      return { ...t, shown };
    });
  }, [seenFrom, seenTo, window, pxPerMs, charPx]);

  // Keep the time under the pointer (or the view's middle) where it was across a zoom.
  useLayoutEffect(() => {
    const el = scroller.current;
    const anchor = pending.current;
    if (!el || !anchor) return;
    el.scrollLeft = (anchor.ms - window.fromMs) * pxPerMs - anchor.left;
    pending.current = null;
  }, [pxPerMs, window.fromMs]);

  const zoomTo = (next: number, left = viewPx / 2) => {
    const el = scroller.current;
    const clamped = Math.max(1, Math.min(MAX_TRACK_PX / viewPx, next));
    if (!el || clamped === zoom) return;
    pending.current = { ms: window.fromMs + (el.scrollLeft + left) / pxPerMs, left };
    setZoom(clamped);
  };

  // Ctrl or Cmd + wheel zooms around the pointer; a plain wheel scrolls time sideways.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const left = e.clientX - el.getBoundingClientRect().left;
        zoomTo(zoom * Math.exp(-e.deltaY / 300), left);
      } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  // Bring the selected mark into view when it is chosen from outside the band or by keys.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !selection) return;
    const left = x(selection.from);
    const right = x(Math.max(selection.from, selection.to));
    if (left < el.scrollLeft + 16 || right > el.scrollLeft + el.clientWidth - 16)
      el.scrollLeft = left - el.clientWidth / 3;
  }, [selection?.id, pxPerMs]);

  const step = (by: number) => {
    if (!ordered.length) return;
    const at = selection ? ordered.indexOf(selection) : by > 0 ? -1 : ordered.length;
    const next = ordered[Math.max(0, Math.min(ordered.length - 1, at + by))];
    if (next) select(next.id);
  };
  const onKey = (e: React.KeyboardEvent) => {
    const keys: Record<string, () => void> = {
      ArrowRight: () => step(1),
      ArrowLeft: () => step(-1),
      Home: () => step(-Infinity),
      End: () => step(Infinity),
      Escape: () => select(null),
      "+": () => zoomTo(zoom * 2),
      "=": () => zoomTo(zoom * 2),
      "-": () => zoomTo(zoom / 2),
      "0": () => setZoom(1),
    };
    const act = keys[e.key];
    if (!act || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    act();
  };

  const observedEnd = Math.min(answer.asOfMs, window.toMs);
  /** Earliest and latest observed instant, leaving out the unknown partition. */
  const evidence = useMemo(() => {
    const known = marks.filter((m) => m.tone !== "unknown" || m.kind !== "span");
    if (!known.length) return null;
    return {
      from: Math.min(...known.map((m) => m.from)),
      to: Math.max(...known.map((m) => Math.max(m.from, m.to))),
    };
  }, [marks]);
  const fitEvidence = ({ from, to }: { from: number; to: number }) => {
    const pad = Math.max((to - from) * 0.06, 30_000);
    const next = Math.max(1, Math.min(MAX_TRACK_PX / viewPx, span / (to - from + 2 * pad)));
    pending.current = { ms: from - pad, left: 0 };
    if (next === zoom) {
      scroller.current!.scrollLeft = (from - pad - window.fromMs) * pxPerMs;
      pending.current = null;
    } else setZoom(next);
  };
  const syncs = marks.filter((m) => m.kind === "sync");
  const day = window.day;

  return (
    <div data-activity="band" className="grid gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-ink-2" aria-live="polite" data-band-zoom={zoom}>
          {zoom === 1
            ? "Whole window"
            : `Zoomed ×${zoom < 10 ? zoom.toFixed(1) : Math.round(zoom)}`}
        </span>
        <button
          type="button"
          data-control="quiet"
          onClick={() => zoomTo(zoom / 2)}
          aria-label="Zoom out"
        >
          −
        </button>
        <button
          type="button"
          data-control="quiet"
          onClick={() => setZoom(1)}
          aria-label="Fit the window"
        >
          Fit
        </button>
        <button
          type="button"
          data-control="quiet"
          aria-disabled={!evidence || undefined}
          onClick={() => evidence && fitEvidence(evidence)}
          aria-label="Fit the evidence"
        >
          Fit evidence
        </button>
        <button
          type="button"
          data-control="quiet"
          onClick={() => zoomTo(zoom * 2)}
          aria-label="Zoom in"
        >
          +
        </button>
        <span className="text-ink-mute">
          Ctrl + wheel zooms · ← → step through what was recorded · Esc clears
        </span>
      </div>
      <div
        ref={frame}
        data-band="frame"
        tabIndex={0}
        role="group"
        aria-label="Activity band"
        aria-keyshortcuts="ArrowLeft ArrowRight Home End Escape + - 0"
        onKeyDown={onKey}
      >
        <div data-band="labels">
          <div data-band="label" className="text-ink-mute" data-axis-zone>
            {/* Offsets lead: a narrow column cuts the zone name, which the bounds line repeats. */}
            {offsetIn(window.fromMs, window.zone)}
            {offsetIn(window.toMs - 1, window.zone) !== offsetIn(window.fromMs, window.zone)
              ? ` → ${offsetIn(window.toMs - 1, window.zone)}`
              : ""}{" "}
            · {window.zone}
          </div>
          {rows.map((row) => {
            const lane = row.kind === "track" ? row.track.lane : row.lane;
            const name = row.kind === "track" ? row.track.name : row.kind;
            const title = row.kind === "track" ? row.track.title : "";
            return (
              <div
                key={`${lane}/${name}`}
                data-band="label"
                data-lane-start={row.laneStart || undefined}
              >
                {row.laneStart && <b>{LANE_TITLES[lane]}</b>}
                <span className="truncate">{title}</span>
              </div>
            );
          })}
        </div>
        <div
          ref={scroller}
          data-band="scroll"
          onPointerMove={(e) => {
            const el = scroller.current!;
            const viewX = e.clientX - el.getBoundingClientRect().left;
            // Temporal takes whole milliseconds; a pointer between pixels lands between them.
            const ms = Math.min(
              window.toMs - 1,
              Math.max(
                window.fromMs,
                Math.round(window.fromMs + (viewX + el.scrollLeft) / pxPerMs),
              ),
            );
            const hit = (e.target as HTMLElement).closest<HTMLElement>("[data-mark-id]");
            const mark = hit ? byId.get(hit.dataset.markId!) : undefined;
            const more = Number(hit?.dataset.markCount ?? 1) - 1;
            const at = !mark
              ? ms
              : mark.kind === "span"
                ? Math.min(Math.max(ms, mark.from), Math.max(mark.from, mark.to - 1))
                : mark.from;
            const label = mark ? `${mark.label}${more > 0 ? ` and ${more} more` : ""}` : null;
            setCursor({ ms, at, label, viewX });
          }}
          onPointerLeave={() => setCursor(null)}
          // The readout is placed in the visible viewport; a scroll moves time under a still pointer.
          onScroll={(e) => {
            setCursor(null);
            setScrollX(e.currentTarget.scrollLeft);
          }}
        >
          <div data-band="track-area" style={{ inlineSize: trackPx }}>
            <div data-band="axis">
              {ticks.map(
                (t) =>
                  t.shown && (
                    <span
                      key={t.ms}
                      data-band="tick-label"
                      data-day={t.day || undefined}
                      className="font-mono"
                      style={{ insetInlineStart: x(t.ms) }}
                    >
                      {t.label}
                    </span>
                  ),
              )}
            </div>
            {rows.map((row) =>
              row.kind === "empty" ? (
                <div key={row.lane} data-band="track" data-lane-start data-empty-lane={row.lane}>
                  <span data-band="note">{row.says}</span>
                </div>
              ) : row.kind === "note" ? (
                <div key={`${row.lane}/note`} data-band="track" data-lane-note={row.lane}>
                  <span data-band="note">{row.says}</span>
                </div>
              ) : (
                <div
                  key={`${row.track.lane}/${row.track.name}`}
                  data-band="track"
                  data-lane-start={row.laneStart || undefined}
                  data-track={`${row.track.lane}/${row.track.name}`}
                >
                  {drawnOf(row.track, x).map(({ mark, members }) => (
                    <MarkFace
                      key={mark.id}
                      mark={mark}
                      members={members}
                      window={window}
                      left={x(mark.from)}
                      width={
                        mark.kind === "span" ? Math.max(2, x(mark.to) - x(mark.from)) : undefined
                      }
                      selected={!!selection && members.includes(selection)}
                      coincident={members.some((m) => coincident.has(m.id))}
                      onPress={() => select(mark.id)}
                    />
                  ))}
                </div>
              ),
            )}
            {ticks.map((t) => (
              <span
                key={`grid-${t.ms}`}
                data-band="tick"
                data-day={t.day || undefined}
                style={{ insetInlineStart: x(t.ms) }}
              />
            ))}
            {syncs.map((m) => (
              <span
                key={`sync-${m.id}`}
                data-band="cross"
                data-cross="sync"
                data-mark-tone={m.tone}
                style={{ insetInlineStart: x(m.from) }}
              />
            ))}
            {observedEnd < window.toMs && (
              <div
                data-band="unobserved"
                data-unobserved-from={observedEnd}
                style={{ insetInlineStart: x(observedEnd) }}
              >
                <span className="font-mono">
                  recorded until {clockIn(observedEnd, window.zone, { seconds: true, day })}
                </span>
              </div>
            )}
            {selection && selection.kind === "span" && selection.to > selection.from && (
              <span
                data-band="column"
                style={{
                  insetInlineStart: x(selection.from),
                  inlineSize: x(selection.to) - x(selection.from),
                }}
              />
            )}
            {selection && (
              <span
                data-band="cross"
                data-cross="selected"
                style={{ insetInlineStart: x(selection.from) }}
              />
            )}
            {cursor && (
              <span
                data-band="cross"
                data-cross="cursor"
                style={{ insetInlineStart: x(cursor.ms) }}
              />
            )}
          </div>
        </div>
        {/* The pointer's readout has its own row under the lanes, inside the visible viewport and
            at most half of it wide, so it never covers the axis or runs past either edge. */}
        <div data-band="label" data-band-foot className="text-ink-mute">
          Pointer
        </div>
        <div data-band="foot">
          {cursor ? (
            <span
              data-band="readout"
              data-readout-at={cursor.at}
              className="font-mono"
              style={
                cursor.viewX > viewPx / 2
                  ? { insetInlineEnd: viewPx - cursor.viewX + 4 }
                  : { insetInlineStart: cursor.viewX + 4 }
              }
            >
              {clockIn(cursor.at, window.zone, { seconds: true, day })}
              {repeatedAt(cursor.at, window.zone) ? ` ${offsetIn(cursor.at, window.zone)}` : ""}
              {cursor.label ? ` · ${cursor.label}` : ""}
            </span>
          ) : (
            <span data-band="note">Point at the band to read the time</span>
          )}
        </div>
      </div>
      <span ref={ruler} data-band="ruler" className="font-mono" aria-hidden>
        0000000000
      </span>
      <Legend />
      {selection ? (
        <Inspector
          mark={selection}
          window={window}
          coincident={marks.filter((m) => coincident.has(m.id))}
          trackTitle={trackTitle}
          group={rows.flatMap((r) =>
            r.kind === "track" && r.track.marks.includes(selection)
              ? (drawnOf(r.track, x).find((d) => d.members.includes(selection))?.members ?? [])
              : [],
          )}
          select={select}
        />
      ) : (
        <p className="text-ink-2" data-inspector="none">
          Select a mark to see what was recorded, or focus the band and press → to step through all{" "}
          {marks.length}.
        </p>
      )}
    </div>
  );
}

function MarkFace(p: {
  mark: Mark;
  members: readonly Mark[];
  window: ActivityWindow;
  left: number;
  width: number | undefined;
  selected: boolean;
  coincident: boolean;
  onPress: () => void;
}) {
  const { mark, window } = p;
  const count = p.members.length;
  const when =
    mark.kind === "span"
      ? `${clockIn(mark.from, window.zone, { seconds: true, day: window.day })} to ${clockIn(mark.to, window.zone, { seconds: true, day: window.day })}`
      : clockIn(mark.from, window.zone, { seconds: true, day: window.day });
  return (
    <button
      type="button"
      tabIndex={-1}
      data-mark
      data-mark-id={mark.id}
      data-mark-at={mark.from}
      data-lane={mark.lane}
      data-kind={mark.kind}
      data-source={mark.row.source}
      data-mark-tone={mark.tone}
      data-end={mark.end ?? undefined}
      data-runs-before={(mark.kind === "span" && mark.at < mark.from) || undefined}
      data-runs-after={
        (mark.kind === "span" &&
          mark.through !== null &&
          mark.through > mark.to &&
          mark.end !== "unknown") ||
        undefined
      }
      data-mark-count={count > 1 ? count : undefined}
      data-mark-selected={p.selected || undefined}
      data-coincident={(!p.selected && p.coincident) || undefined}
      aria-label={`${mark.label}, ${when}${count > 1 ? `, and ${count - 1} more here` : ""}`}
      style={{
        insetInlineStart: p.left,
        ...(p.width !== undefined ? { inlineSize: p.width } : {}),
      }}
      onClick={p.onPress}
    />
  );
}

function Legend() {
  const sample = (attrs: Record<string, string>, style: React.CSSProperties = {}) => (
    <i>
      <span data-mark {...attrs} style={{ insetInlineStart: 2, inlineSize: 18, ...style }} />
    </i>
  );
  const point = (attrs: Record<string, string>) => (
    <i>
      <span data-mark data-kind="point" {...attrs} style={{ insetInlineStart: 11 }} />
    </i>
  );
  return (
    <div data-activity="legend" className="flex flex-wrap gap-x-4 gap-y-1 text-ink-2">
      <span>{sample({ "data-kind": "span", "data-mark-tone": "attention" })} app in front</span>
      <span>
        {sample({ "data-kind": "span", "data-mark-tone": "excluded" })} idle or locked, not counted
      </span>
      <span>
        {sample({ "data-kind": "span", "data-mark-tone": "unknown" })} unknown, nothing recorded
      </span>
      <span>
        {sample({ "data-kind": "span", "data-mark-tone": "conflict" })} conflict, records disagree
      </span>
      <span>
        {sample(
          { "data-kind": "span", "data-mark-tone": "attention", "data-end": "unknown" },
          { inlineSize: 10 },
        )}{" "}
        end not recorded
      </span>
      <span>{point({ "data-lane": "model" })} a moment, not a duration</span>
      <span>
        {point({ "data-kind": "sync", "data-lane": "model" })} synchronize, drawn across every lane
      </span>
      <span>
        <i>
          <span data-band="unobserved" style={{ insetInlineStart: 4 }} />
        </i>{" "}
        not recorded yet
      </span>
    </div>
  );
}

// ---- Inspector -------------------------------------------------------------------------------

type Fact = readonly [string, ReactNode, "mono"?];

/** What a selected observation can and cannot say, in the person's words. */
function caveatOf(row: ActivityRow): string {
  switch (row.source) {
    case "tray":
      return "As the Tray recorded it. In front means the app had the screen, not that work happened.";
    case "attention":
      return "Recorded time, split so no moment counts twice. Only these intervals add up to the totals. In front means the app had the screen, not that work happened.";
    case "revit":
      return "A moment Revit reported focus. It does not give time to a model.";
    case "document":
      return "When this computer saw it. Seen open is the first sighting, not necessarily when the file was opened.";
    case "save":
      return "A moment the model was saved. It does not measure time spent.";
    case "work":
      return "A moment the Work changed. It does not measure time spent.";
    case "action":
      return row.run
        ? "Pea did this during a recorded run. How long Pea ran is not recorded."
        : "Who did this is not recorded: a person, Pea, a page or another tool. It is a moment, not a duration.";
    case "document-read":
      return "Pea read this model during a recorded run. How long Pea ran is not recorded.";
    case "machine":
      return "An event on this computer. It does not measure anyone's time.";
    case "sync":
      return "A moment Revit finished synchronizing, not a duration. A picture taken then may since have been removed.";
  }
}

const SYNC_PICTURE: Record<Extract<ActivityRow, { source: "sync" }>["captureOutcome"], string> = {
  captured: "Taken",
  "no-change": "Not needed: nothing changed",
  skipped: "Not taken",
  failed: "Failed",
  unworkshared: "Not taken: the model is not workshared",
};

/** Plain facts first; record identities (ids, sequences, process numbers) under Record details. */
function factsOf(mark: Mark, window: ActivityWindow, track: string) {
  const zone = window.zone;
  const at = (ms: number) => (
    <>
      {clockIn(ms, zone, { seconds: true, day: window.day })}{" "}
      <span className="text-ink-mute">{offsetIn(ms, zone)}</span>
    </>
  );
  const r = mark.row;
  const facts: Fact[] = [["Lane", `${LANE_TITLES[mark.lane]} · ${track}`]];
  const record: Fact[] = [];
  if (r.source === "tray" || r.source === "attention") {
    facts.push(["Began", at(r.at), "mono"], ["Recorded until", at(r.through), "mono"]);
    if (r.source === "tray")
      facts.push([
        "End",
        r.end === "ended"
          ? "Ended as recorded"
          : "Unknown: the Tray cannot say when it ended, and nothing is assumed after the last record",
      ]);
    if (mark.from !== r.at || mark.to !== r.through)
      facts.push([
        "Shown in this window",
        `${clockIn(mark.from, zone, { seconds: true, day: window.day })} to ${clockIn(mark.to, zone, { seconds: true, day: window.day })}`,
        "mono",
      ]);
    facts.push([
      r.source === "tray" && r.end === "unknown" ? "Recorded at least" : "Recorded length",
      lengthOf(r.through - r.at),
      "mono",
    ]);
    if (r.event.kind === "foreground") {
      facts.push(["App", r.event.app]);
      record.push([
        "Process",
        `${r.event.app} · pid ${r.event.pid} · started ${isoUtc(r.event.processStartMs)}`,
        "mono",
      ]);
    }
    if (r.source === "tray") record.push(["Session", r.session, "mono"], ["Record", r.id, "mono"]);
  } else {
    facts.push(["At", at(r.at), "mono"]);
  }
  record.unshift(["UTC", isoUtc(r.at), "mono"]);
  switch (r.source) {
    case "revit":
      facts.push(
        ["Model", documentName(String(r.target.key))],
        ["What", r.event.kind === "view" ? `View ${r.event.viewId}` : "Became the active model"],
      );
      record.push(
        ["Document", String(r.target.key), "mono"],
        [
          "Opening",
          `${r.target.fence.incarnationId} / ${r.target.fence.openId} · epoch ${r.target.fence.keyEpoch}`,
          "mono",
        ],
        ["Process", `pid ${r.pid} · started ${isoUtc(r.processStartMs)}`, "mono"],
        ["Record", r.id, "mono"],
      );
      break;
    case "document":
      facts.push(["Model", documentName(String(r.document))]);
      if (r.action === "document-moved" && r.next !== null)
        facts.push(["Moved to", documentName(String(r.next))]);
      if (r.action === "document-closed" && r.next === null)
        facts.push(["Closed", "Confirmed by Revit"]);
      record.push(
        ["Document", String(r.document), "mono"],
        ["Opening", r.lifetime.join(" / "), "mono"],
        ["Sequence", String(r.seq), "mono"],
      );
      break;
    case "save":
      facts.push(["Model", documentName(String(r.document))], ["Save As", r.saveAs ? "Yes" : "No"]);
      record.push(
        ["Document", String(r.document), "mono"],
        ["Opening", `${r.fence.incarnationId} / ${r.fence.openId}`, "mono"],
        ["Sequence", String(r.seq), "mono"],
      );
      break;
    case "work":
      facts.push(["Tool", r.key.route], ["Revision", String(r.revision)]);
      record.push(["Work", JSON.stringify(r.key), "mono"], ["Sequence", String(r.seq), "mono"]);
      break;
    case "action":
    case "document-read":
      facts.push(["By", r.run ? "Pea" : "Not recorded"]);
      if (r.source === "action") {
        facts.push(["Outcome", r.state]);
        if (r.document !== null) facts.push(["Model", documentName(String(r.document))]);
      } else facts.push(["Model", documentName(String(r.target.key))]);
      record.push(
        ["Receipt", `${r.id} · revision ${r.revision}`, "mono"],
        ["Run", r.run ? `${r.run.thread} / ${r.run.turn}` : "none", "mono"],
        ["Sequence", String(r.seq), "mono"],
      );
      break;
    case "machine":
      if (r.exitCode !== null) facts.push(["Exit code", String(r.exitCode), "mono"]);
      record.push(
        ["Event", r.event, "mono"],
        ["Process session", r.processSessionId ?? "none", "mono"],
        ["Receipt", `${r.id} · revision ${r.revision}`, "mono"],
      );
      break;
    case "sync":
      facts.push(
        ["Model", documentName(String(r.document))],
        ["Outcome", r.status],
        ["Revision", `${r.before.revision} → ${r.after.revision}`, "mono"],
        ["Picture", SYNC_PICTURE[r.captureOutcome]],
      );
      record.push(["Synchronize", r.id, "mono"], ["Document", String(r.document), "mono"]);
      break;
  }
  return { facts, record };
}

function Facts({ list, ...rest }: { list: readonly Fact[]; "data-record"?: boolean }) {
  return (
    <dl className="grid gap-x-3" {...rest}>
      {list.map(([name, value, face]) => (
        <div key={name} className="contents">
          <dt className="text-ink-mute">{name}</dt>
          <dd className={`wrap-anywhere ${face === "mono" ? "font-mono" : ""}`}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Inspector(p: {
  mark: Mark;
  window: ActivityWindow;
  coincident: readonly Mark[];
  group: readonly Mark[];
  trackTitle: (m: Mark) => string;
  select: (id: string) => void;
}) {
  const { mark } = p;
  const byLane = LANES.flatMap((lane) => {
    const list = p.coincident.filter((m) => m.lane === lane);
    return list.length ? [{ lane, list }] : [];
  });
  const { facts, record } = factsOf(mark, p.window, p.trackTitle(mark));
  return (
    <section data-inspector={mark.id} aria-label="Selected observation" className="grid gap-2">
      <h3 className="text-title">{mark.label}</h3>
      <Facts list={facts} />
      <p className="text-ink-2">{caveatOf(mark.row)}</p>
      <details data-inspector-record>
        <summary className="text-ink-2">Record details</summary>
        <Facts list={record} data-record />
      </details>
      {p.group.length > 1 && (
        <div data-inspector-group={p.group.length}>
          <p className="text-ink-2">{p.group.length} observations share this spot on the axis:</p>
          <ul className="grid gap-0.5">
            {p.group.slice(0, 40).map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  data-control="quiet"
                  aria-current={m.id === mark.id || undefined}
                  onClick={() => p.select(m.id)}
                >
                  <span className="font-mono">
                    {clockIn(m.from, p.window.zone, { seconds: true, day: p.window.day })}
                  </span>{" "}
                  {m.label}
                </button>
              </li>
            ))}
          </ul>
          {p.group.length > 40 && (
            <p className="text-ink-mute">
              and {p.group.length - 40} more; step with → to reach them.
            </p>
          )}
        </div>
      )}
      <div data-inspector-coincident={p.coincident.length}>
        <p className="text-ink-2">
          {byLane.length
            ? mark.kind === "span" && mark.to > mark.from
              ? "Also on record during this interval:"
              : "Also on record at this moment:"
            : "Nothing else on record at this moment."}
        </p>
        <ul className="grid gap-0.5">
          {byLane.map(({ lane, list }) => (
            <li key={lane} className="flex flex-wrap items-baseline gap-x-2">
              <b className="text-ink-2">{LANE_TITLES[lane]}</b>
              {list.slice(0, 6).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  data-control="quiet"
                  onClick={() => p.select(m.id)}
                >
                  {m.track === "Attention" ? m.label : `${p.trackTitle(m)}: ${m.label}`}
                </button>
              ))}
              {list.length > 6 && <span className="text-ink-mute">and {list.length - 6} more</span>}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

// ---- Window summary --------------------------------------------------------------------------

/** The window's real bounds, the Host's own totals and every limit on what was recorded. The read's
 *  page count and version stay on data attributes for drives, out of the prose. */
export function Coverage({ answer, window }: { answer: ActivityAnswer; window: ActivityWindow }) {
  const c = answer.coverage;
  const zone = window.zone;
  const hours = (window.toMs - window.fromMs) / 36e5;
  const notes: { text: string; kind: "advisory" | "refused" }[] = [];
  if (c.truncated)
    notes.push({
      kind: "advisory",
      text: `Recorded until ${clockIn(answer.asOfMs, zone, { seconds: true, day: window.day })}. Later time in this window has not happened or not been recorded yet, and is not counted as unknown.`,
    });
  // Tray time is settled only up to its cutoff; the Host leaves the rest of the person's time
  // unknown up to the horizon, and the band never fills it in.
  const observedEnd = Math.min(answer.asOfMs, window.toMs);
  if (c.trayCutoffMs < observedEnd && c.trayCutoffMs > window.fromMs)
    notes.push({
      kind: "advisory",
      text: `Which app was in front is settled until ${clockIn(c.trayCutoffMs, zone, { seconds: true, day: window.day })}. After that it shows as unknown until the Tray records more.`,
    });
  if (c.activity === "evicted")
    notes.push({
      kind: "refused",
      text: "The oldest Tray and Revit focus records were removed to make room. Time they covered shows as unknown.",
    });
  if (c.hostFacts === "gap")
    notes.push({
      kind: "refused",
      text: "Some older model, Work and action records have expired, so moments from that time may be missing.",
    });
  if (c.skippedSyncs > 0)
    notes.push({
      kind: "advisory",
      text: `${c.skippedSyncs} synchronize record${c.skippedSyncs > 1 ? "s" : ""} could not be dated and ${c.skippedSyncs > 1 ? "are" : "is"} left out. ${c.skippedSyncs > 1 ? "They" : "It"} may belong to any day, not necessarily this one.`,
    });
  if (answer.restarts > 0)
    notes.push({
      kind: "advisory",
      text: "New records arrived while this was read, so it was read again from the start. Everything shown comes from one moment.",
    });
  return (
    <div
      data-activity="coverage"
      data-answer-window={`${answer.window.fromMs}-${answer.window.toMs}`}
      data-read-pages={answer.pages}
      data-read-version={answer.version}
      className="grid gap-1"
    >
      <p className="font-mono" data-window-bounds={`${window.fromMs}-${window.toMs}`}>
        {Temporal.Instant.fromEpochMilliseconds(window.fromMs)
          .toZonedDateTimeISO(zone)
          .toPlainDateTime()
          .toString({ smallestUnit: "minute" })
          .replace("T", " ")}{" "}
        ({offsetIn(window.fromMs, zone)}) to{" "}
        {Temporal.Instant.fromEpochMilliseconds(window.toMs)
          .toZonedDateTimeISO(zone)
          .toPlainDateTime()
          .toString({ smallestUnit: "minute" })
          .replace("T", " ")}{" "}
        ({offsetIn(window.toMs, zone)}) · {zone} ·{" "}
        {Number.isInteger(hours) ? `${hours} h` : `${hours.toFixed(2)} h`}
        {hours !== 24 * window.days ? " (clock change)" : ""}
      </p>
      <dl className="flex flex-wrap gap-x-4 font-mono" data-activity-totals>
        <div className="flex gap-1">
          <dt className="text-ink-mute">app in front</dt>
          <dd data-total="foreground">{lengthOf(c.foregroundMs)}</dd>
        </div>
        <div className="flex gap-1">
          <dt className="text-ink-mute">idle or locked</dt>
          <dd data-total="excluded">{lengthOf(c.excludedMs)}</dd>
        </div>
        <div className="flex gap-1">
          <dt className="text-ink-mute">unknown</dt>
          <dd data-total="unknown">{lengthOf(c.unknownMs)}</dd>
        </div>
        <div className="flex gap-1">
          <dt className="text-ink-mute">conflict</dt>
          <dd data-total="conflict">{lengthOf(c.conflictMs)}</dd>
        </div>
        <div className="flex gap-1">
          <dt className="text-ink-mute">records</dt>
          <dd data-total="rows">{c.totalRows}</dd>
        </div>
      </dl>
      <p className="text-ink-mute">
        Totals count recorded time only, and no moment twice. Read at{" "}
        {clockIn(answer.readAtMs, zone, { seconds: true, day: window.day })}; press Refresh for
        anything newer.
      </p>
      {notes.map((n) => (
        <p
          key={n.text}
          role="note"
          data-coverage-note={n.kind}
          data-tone={n.kind === "refused" ? "caution" : undefined}
          className={n.kind === "refused" ? "" : "text-ink-2"}
        >
          {n.text}
        </p>
      ))}
    </div>
  );
}

export function EmptyWindow() {
  return (
    <Empty story="scope" exit="Choose another day, or refresh after the Tray has recorded.">
      Nothing was recorded in this window.
    </Empty>
  );
}
