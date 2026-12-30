import type { activityObserveSchema, shellActivity } from "@pe/host-contracts/agent";
import type { CoreDb } from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { and, eq, isNull, like, lt, sql } from "drizzle-orm";
import { z } from "zod";

const { activity } = peDbSchema;
const SOURCE_META = "observed-source";
const PREFIX = "observed:";
const cap = 20_000;
const maxSources = 64;
const synced = z.strictObject({ at: z.int(), fromMs: z.int().nullable(), nextWithinMs: z.int() });
type Observe = z.infer<typeof activityObserveSchema>;
type Row = Extract<z.infer<typeof shellActivity.data>["rows"][number], { source: "observed" }>;

const put = (
  tx: CoreDb,
  source: string,
  entryKey: string,
  atMs: number,
  throughMs: number | null,
  value: unknown,
) => {
  const payloadJson = JSON.stringify(value);
  tx.insert(activity)
    .values({ source, entryKey, atMs, throughMs, payloadJson })
    .onConflictDoUpdate({
      target: [activity.source, activity.entryKey],
      set: { atMs, throughMs, payloadJson },
    })
    .run();
};

const sources = (db: CoreDb) =>
  db
    .select({ key: activity.entryKey, value: activity.payloadJson })
    .from(activity)
    .where(eq(activity.source, SOURCE_META))
    .orderBy(activity.entryKey)
    .all()
    .flatMap(({ key, value }) => {
      try {
        return [{ from: key, ...synced.parse(JSON.parse(value)) }];
      } catch {
        return [];
      }
    });

export function storeObserved(
  tx: CoreDb,
  { from, rows, covered, nextWithinMs }: Observe,
  now: number,
) {
  const known = sources(tx);
  const last = known.find((each) => each.from === from);
  if (!last && known.length >= maxSources) return null;
  const src = `${PREFIX}${from}`;
  const mine = eq(activity.source, src);
  if (last && now > last.at + last.nextWithinMs)
    tx.update(activity)
      .set({
        throughMs: sql<number>`max(${activity.atMs}, ${last.at})`,
        payloadJson: sql`json_set(${activity.payloadJson}, '$.through', max(${activity.atMs}, ${last.at}))`,
      })
      .where(and(mine, isNull(activity.throughMs)))
      .run();
  for (const { id, ...row } of rows) put(tx, src, id, row.at, row.through ?? null, row);
  const earlier = last?.fromMs ?? null;
  const fromMs = covered ? Math.min(covered.fromMs, earlier ?? covered.fromMs) : earlier;
  put(tx, SOURCE_META, from, now, fromMs, { at: now, fromMs, nextWithinMs: nextWithinMs ?? 0 });
  tx.delete(activity)
    .where(
      and(
        mine,
        sql`${activity.seq} in (select ${activity.seq} from ${activity} where ${mine} order by ${activity.atMs} desc, ${activity.seq} desc limit -1 offset ${cap})`,
      ),
    )
    .run();
  return rows.length;
}

export function readObserved(db: CoreDb, fromMs: number, toMs: number, asOfMs: number) {
  const alive = sources(db);
  const byFrom = new Map(alive.map((s) => [s.from, s]));
  const rows = db
    .select({ source: activity.source, key: activity.entryKey, value: activity.payloadJson })
    .from(activity)
    .where(
      and(
        like(activity.source, `${PREFIX}%`),
        lt(activity.atMs, Math.min(toMs, Number.MAX_SAFE_INTEGER)),
        sql`coalesce(${activity.throughMs}, ${asOfMs}) >= ${Math.max(fromMs, Number.MIN_SAFE_INTEGER)}`,
      ),
    )
    .orderBy(activity.source, activity.entryKey)
    .all()
    .map(({ source: src, key, value }): Row => {
      const from = src.slice(PREFIX.length);
      const stored = JSON.parse(value) as Omit<
        Row,
        "source" | "from" | "id" | "end" | "through"
      > & { through: number | null };
      const s = byFrom.get(from);
      const through =
        stored.through ??
        (s && asOfMs <= s.at + s.nextWithinMs ? asOfMs : Math.max(stored.at, s?.at ?? 0));
      return {
        source: "observed",
        from,
        ...stored,
        id: key,
        through: Math.max(stored.at, Math.min(through, asOfMs)),
        end: stored.through === null || stored.through > asOfMs ? "unknown" : "ended",
      };
    })
    .filter((row) => row.through >= fromMs);
  return {
    rows,
    coverage: alive.map(({ from, at, fromMs: back }) => ({ from, syncedMs: at, fromMs: back })),
  };
}
