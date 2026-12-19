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
    ...state.options,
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

/** Installed Host only. An unfinished span is stored as unknown on every sample, so even an
 * abrupt exit cannot turn the next boot into evidence about the intervening hours. */
export class ActivityHistory {
  #current?: { key: string; row: Span; sequence: number };

  constructor(
    private readonly db: PeDb,
    private readonly limit = ACTIVITY_CAP,
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > ACTIVITY_CAP)
      throw Error("Invalid activity retention");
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
        previous?.row.event.kind !== "foreground" ||
        at < previous.row.at ||
        at > previous.row.through + maxGapMs
      )
        return;
      this.db.transaction("activity.focus", (tx) => append(tx, input, this.limit));
      return;
    }
    const { event, sequence, session, source } = input;
    const contiguous =
      previous &&
      previous.row.session === input.session &&
      sequence === previous.sequence + 1 &&
      at >= previous.row.through &&
      at - previous.row.through <= maxGapMs;
    if (!contiguous || event.kind === "gap") this.disconnect();
    if (event.kind === "gap") return;
    if (event.kind === "stop") {
      this.disconnect();
      if (contiguous)
        this.db.transaction("activity.stop", (tx) =>
          update(tx, previous.key, { ...previous.row, through: at, end: "ended" }),
        );
      return;
    }
    this.#current = this.db.transaction("activity.sample", (tx) => {
      if (contiguous) {
        if (same(previous.row.event, event)) {
          const row = { ...previous.row, through: at };
          if (update(tx, previous.key, row)) return { key: previous.key, row, sequence };
        } else {
          // The switch occurred somewhere between samples. Never charge that interval to either app.
          update(tx, previous.key, { ...previous.row, end: "ended" });
        }
      }
      const row: Span = { source, session, at, event, through: at, end: "unknown" };
      return { key: append(tx, row, this.limit), row, sequence };
    });
  }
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
  return rows.flatMap<ActivityRecord>(({ key, value }) => {
    try {
      return [{ id: key, ...visible.parse(JSON.parse(value)) }];
    } catch {
      return [];
    }
  });
}
