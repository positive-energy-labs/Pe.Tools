import {
  activityMarkId,
  newTimeEntryKey,
  type shellActivity,
  type TimeDraftEntry,
  type TimeEvidence,
} from "@pe/host-contracts/agent";
import type { z } from "zod";

type Page = z.output<typeof shellActivity.data>;
type Row = Page["rows"][number];
/** Every page of one frozen read: one window, one horizon, one version. */
export type ActivityAnswer = Omit<Page, "rows" | "next"> & { rows: Row[] };

type AttentionKind = Extract<Row, { source: "attention" }>["event"]["kind"];
export interface CompactInterval {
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
export const maxEntries = 64;
const listedApps = 512;

export interface Allocation {
  readonly entries: TimeDraftEntry[];
  readonly apps: TimeEvidence["apps"];
  readonly otherAppsMs: number;
}

/** One entry per foreground application with its measured attention, after `carried`: entries
 * already sent, kept unchanged, whose measured time is not drafted again. Each new entry is rounded
 * down to whole hundredths of an hour and capped at 24 h; what that leaves out stays in `apps`.
 * Activity, line and detail are the person's to supply: the Host never guesses a project or a
 * billing activity. */
export function localDraftEntries(
  compact: CompactActivity,
  carried: readonly TimeDraftEntry[] = [],
): Allocation {
  const apps = new Map<string, { ms: number; basis: string[] }>();
  for (const interval of compact.intervals) {
    if (interval.kind !== "foreground" || interval.app === undefined) continue;
    const app = apps.get(interval.app) ?? { ms: 0, basis: [] };
    app.ms += interval.through - interval.at;
    if (app.basis.length < 200) app.basis.push(interval.id);
    apps.set(interval.app, app);
  }
  const sent = new Map<string, number>();
  for (const { measured } of carried)
    if (measured) sent.set(measured.app, (sent.get(measured.app) ?? 0) + measured.ms);
  const fresh = [...apps.entries()]
    .map(([app, { ms, basis }]) => ({ app, ms: Math.max(0, ms - (sent.get(app) ?? 0)), basis }))
    .filter(({ ms }) => Math.floor(ms / hundredthHourMs) > 0)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, Math.max(0, maxEntries - carried.length))
    .map(
      ({ app, ms, basis }): TimeDraftEntry => ({
        key: newTimeEntryKey(),
        hours: Math.min(24, Math.floor(ms / hundredthHourMs) / 100),
        activity: null,
        line: null,
        category: null,
        detail: "",
        unbilledReason: null,
        basis,
        measured: { ms, app },
      }),
    );
  const entries = [...carried, ...fresh];
  return { entries, ...appsOf(compact, entries) };
}

/** Measured foreground per application, largest first, beside what `entries` claim for it. */
export function appsOf(
  compact: CompactActivity,
  entries: readonly TimeDraftEntry[],
): Omit<Allocation, "entries"> {
  const ms = new Map<string, number>();
  for (const interval of compact.intervals)
    if (interval.kind === "foreground" && interval.app !== undefined)
      ms.set(interval.app, (ms.get(interval.app) ?? 0) + interval.through - interval.at);
  const drafted = new Map<string, number>();
  for (const { measured, hours } of entries)
    if (measured) drafted.set(measured.app, (drafted.get(measured.app) ?? 0) + msOfHours(hours));
  const measured = [...ms.entries()]
    .map(([app, ms]) => ({ app, ms, drafted: drafted.get(app) ?? 0 }))
    .sort((a, b) => b.ms - a.ms || (a.app < b.app ? -1 : 1));
  return {
    apps: measured.slice(0, listedApps),
    otherAppsMs: measured.slice(listedApps).reduce((sum, { ms }) => sum + ms, 0),
  };
}

export function evidenceOf(
  answer: ActivityAnswer,
  compact: CompactActivity,
  { apps, otherAppsMs }: Allocation,
): TimeEvidence {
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
