/**
 * The activity band's model: one local calendar window in a named time zone, the one dated read's
 * answer across all of its pages, and how each observation is drawn. Pure: no React, no fetch.
 *
 * Rules carried from the read (`shellActivity` in `@pe/host-contracts/agent`):
 * - Only attention rows partition time; Tray observations keep their original bounds and may overlap.
 * - Nothing is drawn past `asOfMs`. The unobserved future is neither unknown nor idle time.
 * - Points stay points: focus, lifecycle, saves, Work, receipts, machine events and syncs never
 *   become durations.
 */
import type { ActivityRow, ActivityWindow } from "#/work/use-activity";

export const MAX_DAYS = 7;

/** The browser's own zone: the default until the person names another. */
export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function validZone(zone: string): boolean {
  try {
    Temporal.Now.instant().toZonedDateTimeISO(zone);
    return true;
  } catch {
    return false;
  }
}

export const todayIn = (zone: string) => Temporal.Now.plainDateISO(zone).toString();

export function validDay(day: string): boolean {
  try {
    return Temporal.PlainDate.from(day, { overflow: "reject" }).toString() === day;
  } catch {
    return false;
  }
}

export const shiftDay = (day: string, by: number) =>
  Temporal.PlainDate.from(day).add({ days: by }).toString();

/**
 * Local midnight of `day` to local midnight `days` later, in `zone`. Calendar days, not 24-hour
 * blocks: a day with a clock change is 23 or 25 hours. `startOfDay` handles zones whose midnight
 * does not exist on a transition day. A whole day the zone skipped (Pacific/Apia, 2011-12-30)
 * starts on the next day that exists: the window's `day` says which, so the caller can tell the
 * person instead of showing the next day under the date they asked for.
 */
export function windowOf(day: string, days: number, zone: string): ActivityWindow {
  const start = Temporal.PlainDate.from(day).toZonedDateTime({ timeZone: zone });
  const end = start.add({ days }).startOfDay();
  return {
    fromMs: start.epochMilliseconds,
    toMs: end.epochMilliseconds,
    zone,
    day: start.toPlainDate().toString(),
    days,
  };
}

const zoned = (ms: number, zone: string) =>
  Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone);

/** Wall-clock time in `zone`; seconds when they matter, the date when it differs from `day`. */
export function clockIn(ms: number, zone: string, opts: { seconds?: boolean; day?: string } = {}) {
  const t = zoned(ms, zone);
  const time = t.toLocaleString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    ...(opts.seconds ? { second: "2-digit" } : {}),
    hourCycle: "h23",
  });
  const date = t.toPlainDate().toString();
  return opts.day === undefined || opts.day === date ? time : `${date} ${time}`;
}

/** `+09:00`-style offset of `zone` at `ms`. */
export const offsetIn = (ms: number, zone: string) => zoned(ms, zone).offset;

/** A wall time the zone shows twice (the clock went back); only its offset tells the two apart. */
export function repeatedAt(ms: number, zone: string): boolean {
  const wall = zoned(ms, zone).toPlainDateTime();
  return (
    wall.toZonedDateTime(zone, { disambiguation: "earlier" }).epochMilliseconds !==
    wall.toZonedDateTime(zone, { disambiguation: "later" }).epochMilliseconds
  );
}

export const isoUtc = (ms: number) => new Date(ms).toISOString();

/** A measured length: whole seconds under an hour, minutes above; never rounded up to look busier. */
export function lengthOf(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

// ---- Ticks on the one axis -------------------------------------------------------------------

type Step = { readonly unit: "second" | "minute" | "hour" | "day"; readonly n: number };
const STEPS: readonly Step[] = [
  { unit: "second", n: 1 },
  { unit: "second", n: 5 },
  { unit: "second", n: 15 },
  { unit: "second", n: 30 },
  { unit: "minute", n: 1 },
  { unit: "minute", n: 5 },
  { unit: "minute", n: 15 },
  { unit: "minute", n: 30 },
  { unit: "hour", n: 1 },
  { unit: "hour", n: 3 },
  { unit: "hour", n: 6 },
  { unit: "hour", n: 12 },
  { unit: "day", n: 1 },
  { unit: "day", n: 2 },
];
const STEP_MS = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5 } as const;

export interface Tick {
  readonly ms: number;
  readonly label: string;
  /** A local midnight: drawn stronger, labelled with the date. */
  readonly day: boolean;
}

/**
 * Zone-aligned ticks (hours on the local hour, even in half-hour zones), at least `minPx` apart,
 * from `fromMs` to `toMs`: the caller passes the visible stretch, so a deep zoom still reaches the
 * window's last instant. A repeated wall time carries its offset.
 */
export function ticksOf(
  fromMs: number,
  toMs: number,
  zone: string,
  pxPerMs: number,
  minPx = 72,
): Tick[] {
  const step = STEPS.find((s) => s.n * STEP_MS[s.unit] * pxPerMs >= minPx) ?? STEPS.at(-1)!;
  const ticks: Tick[] = [];
  let t = zoned(fromMs, zone).round({
    smallestUnit: step.unit,
    roundingIncrement: step.unit === "day" ? 1 : step.n,
    roundingMode: "ceil",
  });
  const seconds = step.unit === "second";
  for (let i = 0; i < 2000 && t.epochMilliseconds < toMs; i++) {
    const midnight = t.hour === 0 && t.minute === 0 && t.second === 0;
    ticks.push({
      ms: t.epochMilliseconds,
      day: midnight,
      label: midnight
        ? t
            .toPlainDate()
            .toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short" })
        : `${clockIn(t.epochMilliseconds, zone, { seconds })}${repeatedAt(t.epochMilliseconds, zone) ? ` ${t.offset}` : ""}`,
    });
    const next = t.add({ [`${step.unit}s`]: step.n });
    // Align again after a clock change so ticks stay on the local grid.
    t =
      step.unit === "day"
        ? next.startOfDay()
        : next.round({ smallestUnit: step.unit, roundingIncrement: step.n, roundingMode: "floor" });
    if (t.epochMilliseconds <= ticks.at(-1)!.ms) t = next;
  }
  return ticks;
}

// ---- Lanes and marks -------------------------------------------------------------------------

export const LANES = ["person", "model", "work", "pea", "machine", "resources"] as const;
export type Lane = (typeof LANES)[number];

export const LANE_TITLES: Readonly<Record<Lane, string>> = {
  person: "Person",
  model: "Model",
  work: "Work",
  pea: "Pea",
  machine: "Machine",
  resources: "Resources",
};

type Tone = "attention" | "excluded" | "unknown" | "conflict" | "alarm" | "quiet";

/** One drawn observation. `at`/`through` are the original bounds; `from`/`to` what is drawn. */
export interface Mark {
  readonly id: string;
  readonly lane: Lane;
  /** The row inside the lane, e.g. one Tray session or "Saves". */
  readonly track: string;
  readonly kind: "span" | "point" | "sync";
  readonly at: number;
  readonly through: number | null;
  readonly from: number;
  readonly to: number;
  /** `unknown`: the source cannot say when it ended; drawn with an open hatched end. */
  readonly end: "ended" | "unknown" | null;
  readonly tone: Tone;
  readonly label: string;
  readonly row: ActivityRow;
}

/** The track for actions whose receipt names no Pea run. */
const UNATTRIBUTED = "Actions, who is not recorded";

const short = (text: string, n = 8) => (text.length > n ? `${text.slice(0, n)}…` : text);

/** A stable identity per observation, from its source's own id, Host sequence or sync UUID. */
function markIdOf(row: ActivityRow): string {
  switch (row.source) {
    case "tray":
    case "revit":
    case "sync":
      return `${row.source}:${row.id}`;
    case "attention":
      return `attention:${row.at}`;
    default:
      return `${row.source}:${row.seq}`;
  }
}

/** A model's file name from its document key, shortened for a label. */
export const documentName = (key: string) => {
  const tail = key.split(/[\\/]/).at(-1) ?? key;
  return tail.length > 40 ? short(tail, 40) : tail;
};

export function markOf(row: ActivityRow, window: ActivityWindow, asOfMs: number): Mark {
  const id = markIdOf(row);
  const point = (lane: Lane, track: string, label: string, tone: Tone = "quiet"): Mark => ({
    id,
    lane,
    track,
    kind: "point",
    at: row.at,
    through: null,
    from: row.at,
    to: row.at,
    end: null,
    tone,
    label,
    row,
  });
  switch (row.source) {
    case "tray": {
      const e = row.event;
      return {
        id,
        lane: "person",
        // The full session id is the track's identity; two sessions sharing a prefix stay apart.
        // People read the track by when it began (`tracksOf`), never by this id.
        track: `Tray session ${row.session}`,
        kind: "span",
        at: row.at,
        through: row.through,
        from: row.clip.fromMs,
        to: row.clip.toMs,
        end: row.end,
        tone: e.kind === "foreground" ? "attention" : "excluded",
        label: e.kind === "foreground" ? e.app : e.kind === "idle" ? "Idle" : "Locked",
        row,
      };
    }
    case "attention": {
      const e = row.event;
      const tone: Tone =
        e.kind === "foreground"
          ? "attention"
          : e.kind === "unknown"
            ? "unknown"
            : e.kind === "conflict"
              ? "conflict"
              : "excluded";
      const label =
        e.kind === "foreground"
          ? e.app
          : { idle: "Idle", locked: "Locked", unknown: "Unknown", conflict: "Conflict" }[e.kind];
      return {
        id,
        lane: "person",
        track: "Attention",
        kind: "span",
        at: row.at,
        through: row.through,
        from: Math.max(row.at, window.fromMs),
        to: Math.min(row.through, asOfMs, window.toMs),
        end: null,
        tone,
        label,
        row,
      };
    }
    case "revit":
      return point(
        "model",
        "Revit focus",
        `${row.event.kind === "view" ? `View ${row.event.viewId}` : "Active"} · ${documentName(String(row.target.key))}`,
      );
    case "document":
      return point(
        "model",
        "Documents",
        `${{ "document-opened": "Seen open", "document-moved": "Moved", "document-closed": "Closed" }[row.action]} · ${documentName(String(row.document))}`,
      );
    case "save":
      return point(
        "model",
        "Saves",
        `${row.saveAs ? "Save As" : "Save"} · ${documentName(String(row.document))}`,
      );
    case "work":
      return point(
        "work",
        "Work",
        `${row.key.route} · revision ${row.revision}${row.key.binding === "document" ? ` · ${documentName(String(row.key.target))}` : ""}`,
      );
    case "action": {
      // Only a receipt bound to a Pea run is Pea's. Any other caller (a person at the terminal or
      // a browser, a Page, an outside tool) recorded no actor this read can show: a neutral track.
      const label = `Action ${row.state}${row.document ? ` · ${documentName(String(row.document))}` : ""}`;
      const tone = row.state === "failed" ? "alarm" : "quiet";
      return row.run
        ? point("pea", "Pea actions", label, tone)
        : point("work", UNATTRIBUTED, label, tone);
    }
    case "document-read":
      return point("pea", "Document reads", `Read · ${documentName(String(row.target.key))}`);
    case "machine":
      return point(
        "machine",
        "Processes",
        {
          app_boot: "Host started",
          revit_closing: "Revit closing",
          revit_process_exit: `Revit exited${row.exitCode === null ? "" : ` (${row.exitCode})`}`,
          revit_watch_failed: "Revit watch failed",
        }[row.event],
        row.event === "revit_watch_failed" ||
          (row.event === "revit_process_exit" && row.exitCode !== 0 && row.exitCode !== null)
          ? "alarm"
          : "quiet",
      );
    case "sync":
      return {
        ...point(
          "model",
          "Synchronizes",
          `Synchronize ${row.status} · ${documentName(String(row.document))}`,
          row.status === "succeeded" ? "quiet" : row.status === "failed" ? "alarm" : "unknown",
        ),
        kind: "sync",
      };
  }
}

/** Track order inside a lane: the partition first, then the Tray sessions as recorded. */
const TRACK_ORDER = [
  "Attention",
  "Revit focus",
  "Documents",
  "Saves",
  "Synchronizes",
  "Work",
  UNATTRIBUTED,
  "Pea actions",
  "Document reads",
  "Processes",
];
const trackRank = (track: string) => {
  const i = TRACK_ORDER.indexOf(track);
  return i < 0 ? TRACK_ORDER.length : i;
};

export interface Track {
  readonly lane: Lane;
  /** The track's identity, e.g. one Tray session. */
  readonly name: string;
  /** What the person reads: a Tray session by when it began, never by its id. */
  readonly title: string;
  readonly marks: readonly Mark[];
}

export function tracksOf(marks: readonly Mark[], window: ActivityWindow): Track[] {
  const byKey = new Map<string, Mark[]>();
  for (const m of marks) {
    const key = `${m.lane}\u0000${m.track}`;
    const list = byKey.get(key);
    if (list) list.push(m);
    else byKey.set(key, [m]);
  }
  return [...byKey.entries()]
    .map(([key, list]) => {
      const [lane, name] = key.split("\u0000") as [Lane, string];
      const title =
        list[0]!.row.source === "tray"
          ? `Tray from ${clockIn(Math.min(...list.map((m) => m.at)), window.zone, { day: window.day })}`
          : name;
      return { lane, name, title, marks: list };
    })
    .sort(
      (a, b) =>
        LANES.indexOf(a.lane) - LANES.indexOf(b.lane) ||
        trackRank(a.name) - trackRank(b.name) ||
        a.name.localeCompare(b.name),
    );
}

/**
 * Every mark in time order for keyboard travel. Ties keep Host order, which already orders each
 * source by insertion, Host sequence and sync UUID.
 */
export const timeOrder = (marks: readonly Mark[]) =>
  marks
    .map((m, i) => [m, i] as const)
    .sort(([a, i], [b, j]) => a.from - b.from || i - j)
    .map(([m]) => m);
