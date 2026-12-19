import type { CoreDb } from "@pe/host-core";
import { peDbSchema, type PeDb, type PeDbConnection } from "@pe/host-internal/sqlite";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { revitFocusSchema } from "./revit-observations.ts";

const { kv } = peDbSchema;
const ns = "private_activity";
const ACTIVITY_CAP = 50_000;
const maxGapMs = 12_000; // Tray samples every five seconds. Never join across sleep or a stalled pump.
const stamp = z.int().positive().max(8_640_000_000_000_000);
const foreground = z.strictObject({
  kind: z.literal("foreground"),
  app: z.string().min(1).max(128),
  pid: z.int().positive(),
  processStartMs: stamp,
  title: z.string().max(512),
});
const exclusions = [
  z.strictObject({ kind: z.literal("idle") }),
  z.strictObject({ kind: z.literal("locked") }),
] as const;
const state = z.discriminatedUnion("kind", [foreground, ...exclusions]);
const sample = z.strictObject({
  source: z.literal("tray"),
  session: z.uuid(),
  sequence: z.int().positive(),
  at: stamp,
  event: z.discriminatedUnion("kind", [
    foreground.extend({ lastInputMs: stamp }),
    z.strictObject({ kind: z.literal("idle"), lastInputMs: stamp }),
    z.strictObject({ kind: z.literal("locked") }),
    z.strictObject({ kind: z.literal("stop") }),
    z.strictObject({ kind: z.literal("gap") }),
  ]),
});
const span = sample
  .omit({ sequence: true })
  .extend({ event: state, through: stamp, end: z.enum(["ended", "unknown"]) });
type Span = z.infer<typeof span>;
// A PID can be reused. Preserve the admitted process start to join the right Tray window
// even after both Revit sessions have left the fleet.
const focus = revitFocusSchema.extend(foreground.pick({ pid: true, processStartMs: true }).shape);
type RevitFocus = z.infer<typeof focus>;
const visibleSpan = span.extend({
  event: z.discriminatedUnion("kind", [foreground.omit({ title: true }), ...exclusions]),
});
const visible = z.discriminatedUnion("source", [visibleSpan, focus]);
export type ActivityRecord = { id: string } & z.infer<typeof visible>;

// Desktop reads and the sole Tray recorder share one SQLite connection. Only its
// current sample can still extend a span. Reopening the database releases the tail.
type LiveSample = { sampledAt: number; cutoff: number };
const liveSample = new WeakMap<CoreDb, () => LiveSample | undefined>();

/** A quiet sample proves continuity, never input. Freeze before the unsettled tail,
 * even when the last input predates the requested window. */
export function activityHorizon(
  { live }: ReturnType<typeof readActivity>,
  now: number,
  toMs: number,
) {
  return live && live.sampledAt <= now && now - live.sampledAt <= maxGapMs
    ? Math.min(live.cutoff, toMs)
    : Math.min(now, toMs);
}

type Observation = z.infer<typeof sample> | RevitFocus;

const keyOf = (seq: number) => String(seq).padStart(16, "0");
const privateRows = eq(kv.ns, ns);

function append(tx: PeDbConnection, value: Span | RevitFocus, limit: number) {
  const last = tx
    .select({ key: kv.key })
    .from(kv)
    .where(privateRows)
    .orderBy(desc(kv.key))
    .limit(1)
    .get();
  const seq = Number(last?.key ?? 0) + 1;
  const key = keyOf(seq);
  tx.insert(kv)
    .values({ ns, key, value: JSON.stringify(value) })
    .run();
  if (seq > limit)
    tx.delete(kv)
      .where(and(privateRows, lte(kv.key, keyOf(seq - limit))))
      .run();
  return key;
}

function update(tx: PeDbConnection, key: string, value: Span) {
  return tx
    .update(kv)
    .set({ value: JSON.stringify(value) })
    .where(and(privateRows, eq(kv.key, key)))
    .returning({ key: kv.key })
    .get();
}

const same = (left: Span["event"], right: Span["event"]) =>
  left.kind === "foreground" && right.kind === "foreground"
    ? left.app === right.app &&
      left.pid === right.pid &&
      left.processStartMs === right.processStartMs &&
      left.title === right.title
    : left.kind === right.kind;

type Current = {
  session: string;
  sequence: number;
  sampledAt: number;
  since: number;
  event: Span["event"];
  idleFloor: number;
  stored?: { key: string; row: Span };
};

/** The current window can outlive the last input by minutes. Only persist the supported
 * portion. A crash, pause or lock then needs no retrospective edit to undo guessed work. */
export class ActivityHistory {
  #current?: Current;

  constructor(
    private readonly db: PeDb,
    private readonly limit = ACTIVITY_CAP,
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > ACTIVITY_CAP)
      throw Error("Invalid activity retention");
    liveSample.set(db.db, () => {
      const current = this.#current;
      if (!current) return;
      // After a switch without input, typing could open a span at the switch.
      // Until then the interval since the last input stays unknown.
      return { sampledAt: current.sampledAt, cutoff: current.stored?.row.through ?? current.since };
    });
  }

  disconnect() {
    this.#current = undefined;
  }

  /** The sole title-bearing boundary. Never propagate a parser error, statement or payload to logs. */
  line(text: string) {
    try {
      if (text.length > 8192) return this.disconnect();
      this.observe(sample.parse(JSON.parse(text)));
    } catch {
      this.disconnect();
    }
  }

  observe(input: Observation) {
    const { at } = input;
    const previous = this.#current;
    if (input.source === "revit") {
      if (
        previous?.event.kind !== "foreground" ||
        previous.event.pid !== input.pid ||
        previous.event.processStartMs !== input.processStartMs ||
        at < previous.since ||
        at > previous.sampledAt + maxGapMs
      )
        return;
      this.db.transaction("activity.focus", (tx) => append(tx, input, this.limit));
      return;
    }
    const { event: observed, sequence, session, source } = input;
    const prior =
      previous &&
      previous.session === session &&
      sequence === previous.sequence + 1 &&
      at >= previous.sampledAt &&
      at - previous.sampledAt <= maxGapMs
        ? previous
        : undefined;
    if (observed.kind === "gap") return this.disconnect();
    if (observed.kind === "stop") {
      this.disconnect();
      const last = prior?.stored;
      if (last)
        this.db.transaction("activity.stop", (tx) =>
          update(tx, last.key, { ...last.row, end: "ended" }),
        );
      return;
    }
    const { lastInputMs, ...event } =
      observed.kind === "locked" ? { ...observed, lastInputMs: at } : observed;
    if (lastInputMs > at) return this.disconnect();
    const continuing = prior && same(prior.event, event);
    // Keep this boundary across title/app switches, never across a lock, missed sample or restart.
    const idleFloor =
      prior?.event.kind === "foreground" ? Math.max(prior.idleFloor, lastInputMs) : at;
    const since = continuing ? prior.since : event.kind === "idle" ? idleFloor : at;
    const through = event.kind === "foreground" ? lastInputMs : at;
    const current: Current = { session, sequence, sampledAt: at, event, since, idleFloor };
    const last = prior?.stored;
    if (continuing && last && through <= last.row.through) {
      current.stored = last;
    } else if (last || through >= since) {
      current.stored = this.db.transaction("activity.sample", (tx) => {
        if (!continuing && last) update(tx, last.key, { ...last.row, end: "ended" });
        // A foreground switch with no subsequent input can fall entirely inside an idle break.
        if (through < since) return;
        const row: Span = { source, session, at: since, event, through, end: "unknown" };
        if (continuing && last && update(tx, last.key, row)) return { key: last.key, row };
        return { key: append(tx, row, this.limit), row };
      });
    }
    this.#current = current;
  }
}

/** Insertion order shows eviction, never a complete time horizon. */
export function activityEvicted(db: CoreDb) {
  const first = db
    .select({ key: kv.key })
    .from(kv)
    .where(privateRows)
    .orderBy(kv.key)
    .limit(1)
    .get();
  return first !== undefined && first.key > keyOf(1);
}

/** Strip titles inside SQLite, then validate the title-free projection. Only overlapping rows
 * cross into the reader. Idle and locked rows are exclusion evidence. */
export function readActivity(db: CoreDb, fromMs: number, toMs: number) {
  const rows = db
    .select({ key: kv.key, value: sql<string>`json_remove(${kv.value}, '$.event.title')` })
    .from(kv)
    .where(
      and(
        privateRows,
        sql`case when json_valid(${kv.value}) then
      json_extract(${kv.value}, '$.at') < ${toMs} and
      coalesce(json_extract(${kv.value}, '$.through'), json_extract(${kv.value}, '$.at')) >= ${fromMs}
      end`,
      ),
    )
    .orderBy(kv.key)
    .all();
  return {
    live: liveSample.get(db)?.(),
    *[Symbol.iterator](): Generator<ActivityRecord> {
      for (const { key, value } of rows) {
        try {
          yield { id: key, ...visible.parse(JSON.parse(value)) };
        } catch {
          continue;
        }
      }
    },
  };
}
