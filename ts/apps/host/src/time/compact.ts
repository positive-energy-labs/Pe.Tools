import {
  activityMarkId,
  type shellActivity,
  type TimeDraftEntry,
  type TimeEvidence,
} from "@pe/host-contracts/agent";
import type { z } from "zod";

type Page = z.output<typeof shellActivity.data>;
type Row = Page["rows"][number];
/** Every page of one frozen read: one window, one horizon, one version. */
export type ActivityAnswer = Omit<Page, "rows" | "next"> & { rows: Row[] };

const dayMs = 86_400_000;
/** UTC offset of `zone` at `utcMs`, from Intl's wall clock. */
function offsetMs(utcMs: number, zone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(utcMs)
      .map(({ type, value }) => [type, Number(value)]),
  );
  const wall = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return wall - Math.floor(utcMs / 1000) * 1000;
}
function midnight(day: string, zone: string) {
  const wall = Date.parse(day + "T00:00:00Z");
  const first = wall - offsetMs(wall, zone);
  return wall - offsetMs(first, zone);
}
/** A local calendar day is [its midnight, the next midnight), so a DST day is 23 or 25 hours. */
export function localDayWindow(day: string, zone: string) {
  const next = new Date(Date.parse(day + "T00:00:00Z") + dayMs).toISOString().slice(0, 10);
  return { fromMs: midnight(day, zone), toMs: midnight(next, zone) };
}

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

/** The bounded, title-free input any draft is built from. */
export const compactCapBytes = 24 * 1024;

/** Attention is the only additive source. Adjacent intervals of one kind and app merge; points,
 * observations and document identities stay out, so nothing here can assign time to a model. */
export function compactActivity(answer: ActivityAnswer): CompactActivity | "too-much-activity" {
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
  const compact = { intervals, syncs };
  return Buffer.byteLength(JSON.stringify(compact)) > compactCapBytes
    ? "too-much-activity"
    : compact;
}

const hundredthHourMs = 36_000;

/** One entry per foreground application with its measured attention. Activity, line and detail
 * are the person's to supply: the Host never guesses a project or a billing activity. */
export function localDraftEntries(compact: CompactActivity): TimeDraftEntry[] {
  const apps = new Map<string, { ms: number; basis: string[] }>();
  for (const interval of compact.intervals) {
    if (interval.kind !== "foreground" || interval.app === undefined) continue;
    const app = apps.get(interval.app) ?? { ms: 0, basis: [] };
    app.ms += interval.through - interval.at;
    if (app.basis.length < 200) app.basis.push(interval.id);
    apps.set(interval.app, app);
  }
  return [...apps.entries()]
    .map(([app, { ms, basis }]) => ({ app, ms, basis }))
    .filter(({ ms }) => Math.floor(ms / hundredthHourMs) > 0)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 64)
    .map(({ app, ms, basis }, index) => ({
      key: "e" + index.toString(36),
      // Rounded down: a drafted entry never claims more time than was measured.
      hours: Math.min(24, Math.floor(ms / hundredthHourMs) / 100),
      activity: null,
      line: null,
      category: null,
      detail: "",
      unbilledReason: null,
      basis,
      measured: { ms, app },
    }));
}

export function evidenceOf(answer: ActivityAnswer, compact: CompactActivity): TimeEvidence {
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
  };
}
