import type { CoreDb } from "@pe/host-core";
import { peDbSchema, type PeDb } from "@pe/host-internal/sqlite";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { revitFocusSchema } from "./revit-observations.ts";

const { activity } = peDbSchema;
const SOURCE = "tray";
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
const privateRows = eq(activity.source, SOURCE);

const SQL_LAST = "SELECT entry_key FROM activity WHERE source = ? ORDER BY entry_key DESC LIMIT 1";
const SQL_INS =
  "INSERT INTO activity (source, entry_key, document_key, at_ms, through_ms, payload_json) VALUES (?, ?, ?, ?, ?, ?)";
const SQL_DEL = "DELETE FROM activity WHERE source = ? AND entry_key <= ?";
const SQL_UPD =
  "UPDATE activity SET at_ms = ?, through_ms = ?, payload_json = ? WHERE source = ? AND entry_key = ?";

function append(db: PeDb, value: Span | RevitFocus | Captured, limit: number) {
  const last = db.raw.prepare(SQL_LAST).get(SOURCE) as { entry_key?: string } | undefined;
  const seq = Number(last?.entry_key ?? 0) + 1;
  const key = keyOf(seq);
  const throughMs = "through" in value ? value.through : value.at;
  const docKey = value.source === "revit" ? value.target.key : null;
  db.raw.prepare(SQL_INS).run(SOURCE, key, docKey, value.at, throughMs, JSON.stringify(value));
  if (seq > limit) db.raw.prepare(SQL_DEL).run(SOURCE, keyOf(seq - limit));
  return key;
}

const update = (db: PeDb, key: string, value: Span | Captured) =>
  db.raw.prepare(SQL_UPD).run(value.at, value.through, JSON.stringify(value), SOURCE, key).changes >
  0;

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
    this.db.transaction("activity.capture", () => {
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
        const kept = open && update(this.db, open.key, row);
        held.set(id, { key: kept ? open.key : append(this.db, row, this.limit), row });
      }
      for (const [id, open] of this.#capture)
        if (!held.has(id)) update(this.db, open.key, { ...open.row, end: "ended" });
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
      this.db.transaction("activity.focus", () => append(this.db, input, this.limit));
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
        this.db.transaction("activity.stop", () =>
          update(this.db, last.key, { ...last.row, end: "ended" }),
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
      current.stored = this.db.transaction("activity.sample", () => {
        if (!continuing && last) update(this.db, last.key, { ...last.row, end: "ended" });
        if (through < since) return;
        const row: Span = { source, session, at: since, event, through, end: "unknown" };
        if (continuing && last && update(this.db, last.key, row)) return { key: last.key, row };
        return { key: append(this.db, row, this.limit), row };
      });
    }
    this.#current = current;
    if (!continuing && event.kind === "idle") this.#onIdle?.(at);
  }
}

export function activityEvicted(db: CoreDb) {
  const first = db
    .select({ key: activity.entryKey })
    .from(activity)
    .where(privateRows)
    .orderBy(activity.entryKey)
    .limit(1)
    .get();
  return first !== undefined && first.key > keyOf(1);
}

export function readActivity(db: CoreDb, fromMs: number, toMs: number) {
  const upper = Math.min(toMs, Number.MAX_SAFE_INTEGER);
  const lower = Math.max(fromMs, Number.MIN_SAFE_INTEGER);
  const rows = db
    .select({ key: activity.entryKey, value: activity.payloadJson })
    .from(activity)
    .where(
      and(
        privateRows,
        lt(activity.atMs, upper),
        gte(sql<number>`coalesce(${activity.throughMs}, ${activity.atMs})`, lower),
      ),
    )
    .orderBy(activity.entryKey)
    .all();
  return rows.flatMap<ActivityRecord>(({ key, value }) => {
    try {
      return [{ id: key, ...visible.parse(JSON.parse(value)) }];
    } catch {
      return [];
    }
  });
}
