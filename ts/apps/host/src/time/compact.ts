import {
  activityMarkId,
  newTimeEntryKey,
  type shellActivity,
  type TimeDraft,
  type TimeDraftEntry,
} from "@pe/host-contracts/agent";
import type { z } from "zod";

type Page = z.output<typeof shellActivity.data>;
type Row = Page["rows"][number];
/** Every page of one frozen read: one window, one horizon, one version. */
export type ActivityAnswer = Omit<Page, "rows" | "next"> & { rows: Row[] };

type AttentionKind = Extract<Row, { source: "attention" }>["event"]["kind"];
interface CompactInterval {
  readonly id: string;
  readonly at: number;
  readonly through: number;
  readonly kind: AttentionKind;
  readonly app?: string;
}
export interface CompactActivity {
  readonly intervals: readonly CompactInterval[];
  readonly syncs: readonly { readonly id: string; readonly at: number; readonly status: string }[];
}

/** Attention is the only additive source. Adjacent intervals of one kind and app merge; points,
 * observations and document identities stay out, so nothing here can assign time to a model.
 * Never refused for size: totals cover the whole day, and only what a draft stores is bounded
 * (64 entries of at most 200 basis ids, 512 listed applications). */
export function compactActivity(answer: ActivityAnswer): CompactActivity {
  const intervals: CompactInterval[] = [];
  const syncs: { id: string; at: number; status: string }[] = [];
  for (const row of answer.rows) {
    if (row.source === "sync")
      syncs.push({ id: activityMarkId(row), at: row.at, status: row.status });
    if (row.source !== "attention") continue;
    const app = row.event.kind === "foreground" ? row.event.app : undefined;
    const last = intervals.at(-1);
    if (last && last.through === row.at && last.kind === row.event.kind && last.app === app)
      intervals[intervals.length - 1] = { ...last, through: row.through };
    else
      intervals.push({
        id: activityMarkId(row),
        at: row.at,
        through: row.through,
        kind: row.event.kind,
        ...(app === undefined ? {} : { app }),
      });
  }
  return { intervals, syncs };
}

const hundredthHourMs = 36_000;
const msOfHours = (hours: number) => Math.round(hours * 100) * hundredthHourMs;
const maxEntries = 64;
const listedApps = 512;
const maxSpans = 64;
const maxMarks = 200;

/** A half-open span of instants, `[from, to)`. */
export type Span = readonly [number, number];

/** Sorted, disjoint and merged. */
function union(spans: readonly Span[]): Span[] {
  const out: [number, number][] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else if (from < to) out.push([from, to]);
  }
  return out;
}

/** `range` without `cut` (sorted and disjoint). */
function minus([from, to]: Span, cut: readonly Span[]): Span[] {
  const out: Span[] = [];
  let at = from;
  for (const [a, b] of cut) {
    if (b <= at || a >= to) continue;
    if (a > at) out.push([at, a]);
    at = Math.max(at, b);
  }
  if (at < to) out.push([at, to]);
  return out;
}

/** How much of `[from, to)` lies inside `spans` (sorted and disjoint). */
function overlap(from: number, to: number, spans: readonly Span[]) {
  let ms = 0;
  for (const [a, b] of spans) ms += Math.max(0, Math.min(to, b) - Math.max(from, a));
  return ms;
}

/** Recorded time an entry already sent claims: its application and the spans it covers. */
export interface Claim {
  readonly app: string;
  readonly spans: readonly Span[];
}

export interface Allocation {
  readonly entries: TimeDraftEntry[];
  readonly apps: TimeDraft["evidence"]["apps"];
  readonly otherAppsMs: number;
}

/** The instants this read actually observed: the window up to its horizon and the Tray cutoff.
 * Later time is unknown, so no entry may claim it before it is recorded. */
export const observedOf = (answer: ActivityAnswer): Span => [
  answer.fromMs,
  Math.max(answer.fromMs, Math.min(answer.toMs, answer.asOfMs, answer.coverage.trayCutoffMs)),
];

/** Entries already sent (`carried`) stay exactly as they are, first. Each new entry takes one
 * foreground application's time inside `observed` that no sent entry claims (`claims`, from any
 * day whose window overlaps this one): attribution by instants, never by subtracting totals, so a
 * rebuild in another window or after more recording assigns only time that is really new. Each new
 * entry is rounded down to whole hundredths of an hour and capped at 24 h, and its band links are
 * chosen after that allocation. When overlap cannot be determined (`unknowable`: a sent entry's
 * record could not be read, or the free time is too fragmented to record), that application is
 * left for the person to review. Activity, line and detail are the person's: the Host never
 * guesses a project or a billing activity. */
export function localDraftEntries(
  compact: CompactActivity,
  observed: Span,
  carried: readonly TimeDraftEntry[] = [],
  claims: readonly Claim[] = [],
  unknowable = false,
): Allocation {
  const intervals = new Map<string, CompactInterval[]>();
  for (const interval of compact.intervals) {
    if (interval.kind !== "foreground" || interval.app === undefined) continue;
    if (Math.min(interval.through, observed[1]) <= Math.max(interval.at, observed[0])) continue;
    intervals.set(interval.app, [...(intervals.get(interval.app) ?? []), interval]);
  }
  const claimed = new Map<string, Span[]>();
  const sent = [...claims, ...carried.flatMap(({ measured }) => (measured ? [measured] : []))];
  for (const { app, spans } of sent) claimed.set(app, [...(claimed.get(app) ?? []), ...spans]);

  const measured = [...intervals.entries()].map(([app, list]) => {
    const held = union(claimed.get(app) ?? []);
    const free = minus(observed, held);
    let ms = 0;
    let heldMs = 0;
    let count = 0;
    const marks: string[] = [];
    for (const { id, at, through } of list) {
      const from = Math.max(at, observed[0]);
      const to = Math.min(through, observed[1]);
      const inside = overlap(from, to, held);
      ms += to - from;
      heldMs += inside;
      if (to - from - inside <= 0) continue;
      count++;
      if (marks.length < maxMarks) marks.push(id);
    }
    return {
      app,
      ms,
      held: heldMs,
      free,
      count,
      marks,
      review: unknowable || free.length > maxSpans,
    };
  });
  const fresh = measured
    .filter((app) => !app.review && Math.floor((app.ms - app.held) / hundredthHourMs) > 0)
    .sort((a, b) => b.ms - b.held - (a.ms - a.held))
    .slice(0, Math.max(0, maxEntries - carried.length))
    .map(
      (app): TimeDraftEntry => ({
        key: newTimeEntryKey(),
        hours: Math.min(24, Math.floor((app.ms - app.held) / hundredthHourMs) / 100),
        activity: null,
        line: null,
        category: null,
        detail: "",
        unbilledReason: null,
        notes: [],
        measured: {
          app: app.app,
          ms: app.ms - app.held,
          spans: app.free.map(([from, to]) => [from, to] as [number, number]),
          intervals: app.count,
          marks: app.marks,
        },
      }),
    );
  const drafted = new Map(fresh.map((entry) => [entry.measured!.app, msOfHours(entry.hours)]));
  const apps = measured
    .map(({ app, ms, held, review }) => ({
      app,
      ms,
      held,
      drafted: drafted.get(app) ?? 0,
      review,
    }))
    .sort((a, b) => b.ms - a.ms || (a.app < b.app ? -1 : 1));
  return {
    entries: [...carried, ...fresh],
    apps: apps.slice(0, listedApps),
    otherAppsMs: apps.slice(listedApps).reduce((sum, { ms }) => sum + ms, 0),
  };
}

export function evidenceOf(
  answer: ActivityAnswer,
  compact: CompactActivity,
  { apps, otherAppsMs }: Allocation,
): TimeDraft["evidence"] {
  const { coverage } = answer;
  return {
    fromMs: answer.fromMs,
    toMs: answer.toMs,
    asOfMs: answer.asOfMs,
    trayCutoffMs: coverage.trayCutoffMs,
    version: answer.version,
    truncated: coverage.truncated,
    foregroundMs: coverage.foregroundMs,
    excludedMs: coverage.excludedMs,
    unknownMs: coverage.unknownMs,
    conflictMs: coverage.conflictMs,
    syncs: compact.syncs.length,
    activity: coverage.activity,
    hostFacts: coverage.hostFacts,
    apps,
    otherAppsMs,
  };
}
