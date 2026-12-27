import type { CoreDb } from "@pe/host-core";
import { peDbSchema, type PeDb, type PeDbConnection } from "@pe/host-internal/sqlite";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { revitFocusSchema } from "./revit-observations.ts";

const { kv } = peDbSchema;
const ns = "private_activity";
const ACTIVITY_CAP = 50_000;
const maxGapMs = 12_000;
const stamp = z.int().positive().max(8_640_000_000_000_000);
const app = z.string().min(1).max(128);
const foreground = z.strictObject({
  kind: z.literal("foreground"),
  app,
  pid: z.int().positive(),
  processStartMs: stamp,
  title: z.string().max(512),
  detail: z
    .record(z.string().regex(/^[a-z][a-z0-9]{0,31}$/), z.string().min(1).max(512))
    .default({}),
});
const use = z.strictObject({ device: z.enum(["microphone", "camera"]), app });
const capture = { capture: z.array(use).max(16).default([]) };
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
    foreground.extend({ lastInputMs: stamp, ...capture }),
    z.strictObject({ kind: z.literal("idle"), lastInputMs: stamp, ...capture }),
    z.strictObject({ kind: z.literal("locked"), ...capture }),
    z.strictObject({ kind: z.literal("stop") }),
    z.strictObject({ kind: z.literal("gap") }),
  ]),
});
const ends = { through: stamp, end: z.enum(["ended", "unknown"]) };
const span = sample.omit({ sequence: true }).extend({ event: state, ...ends });
type Span = z.infer<typeof span>;
const captured = use.extend({ source: z.literal("capture"), at: stamp, ...ends });
type Captured = z.infer<typeof captured>;
const focus = revitFocusSchema.extend(foreground.pick({ pid: true, processStartMs: true }).shape);
type RevitFocus = z.infer<typeof focus>;
const visible = z.discriminatedUnion("source", [span, focus, captured]);
export type ActivityRecord = { id: string } & z.infer<typeof visible>;

type Observation = z.infer<typeof sample> | RevitFocus;

const keyOf = (seq: number) => String(seq).padStart(16, "0");
const privateRows = eq(kv.ns, ns);

function append(tx: PeDbConnection, value: Span | RevitFocus | Captured, limit: number) {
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

function update(tx: PeDbConnection, key: string, value: Span | Captured) {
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
      left.title === right.title &&
      JSON.stringify(left.detail) === JSON.stringify(right.detail)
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

export class ActivityHistory {
  private readonly db: PeDb;
  private readonly limit: number;
  readonly #onIdle?: (at: number) => void;
  #current?: Current;
  #capture = new Map<string, { key: string; row: Captured }>();

  constructor(db: PeDb, limit = ACTIVITY_CAP, onIdle?: (at: number) => void) {
    this.db = db;
    this.limit = limit;
    this.#onIdle = onIdle;

    if (!Number.isInteger(limit) || limit < 1 || limit > ACTIVITY_CAP)
      throw Error("Invalid activity retention");
  }

  disconnect() {
    this.#current = undefined;
    this.#capture.clear();
  }

  #devices(at: number, uses: readonly z.infer<typeof use>[]) {
    if (!uses.length && !this.#capture.size) return;
    this.db.transaction("activity.capture", (tx) => {
      const held = new Map<string, { key: string; row: Captured }>();
      for (const { device, app } of uses) {
        const id = JSON.stringify([device, app]);
        const open = this.#capture.get(id);
        const row: Captured = {
          source: "capture",
          device,
          app,
          at: open?.row.at ?? at,
          through: at,
          end: "unknown",
        };
        const kept = open && update(tx, open.key, row);
        held.set(id, { key: kept ? open.key : append(tx, row, this.limit), row });
      }
      for (const [id, open] of this.#capture)
        if (!held.has(id)) update(tx, open.key, { ...open.row, end: "ended" });
      this.#capture = held;
    });
  }

  trayCutoff(now: number) {
    const current = this.#current;
    if (!current || current.sampledAt > now || now - current.sampledAt > maxGapMs) return now;
    return current.stored?.row.through ?? current.idleFloor;
  }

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
    const {
      lastInputMs: inputMs,
      capture: uses,
      ...event
    } = observed.kind === "locked" ? { ...observed, lastInputMs: at } : observed;
    if (inputMs > at) return this.disconnect();
    if (!prior) this.#capture.clear();
    this.#devices(at, uses);
    const lastInputMs = uses.length ? at : inputMs;
    const continuing = prior && same(prior.event, event);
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
        if (through < since) return;
        const row: Span = { source, session, at: since, event, through, end: "unknown" };
        if (continuing && last && update(tx, last.key, row)) return { key: last.key, row };
        return { key: append(tx, row, this.limit), row };
      });
    }
    this.#current = current;
    if (!continuing && event.kind === "idle") this.#onIdle?.(at);
  }
}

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

export function readActivity(db: CoreDb, fromMs: number, toMs: number) {
  const rows = db
    .select({ key: kv.key, value: kv.value })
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
