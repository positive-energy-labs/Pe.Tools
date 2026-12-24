import type { activityObserveSchema, shellActivity } from "@pe/host-contracts/agent";
import type { CoreDb } from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

const { kv } = peDbSchema;
const ns = "private_observed";
const inNs = eq(kv.ns, ns);
const cap = 20_000;
const maxSources = 64;
const synced = z.strictObject({
  at: z.int(),
  fromMs: z.int().nullable(),
  nextWithinMs: z.int(),
});
type Observe = z.infer<typeof activityObserveSchema>;
type Page = z.infer<typeof shellActivity.data>;
type Row = Extract<Page["rows"][number], { source: "observed" }>;

function sources(db: CoreDb) {
  return db
    .select({ key: kv.key, value: kv.value })
    .from(kv)
    .where(and(inNs, sql`${kv.key} like 's:%'`))
    .all()
    .flatMap(({ key, value }) => {
      try {
        return [{ from: key.slice(2), ...synced.parse(JSON.parse(value)) }];
      } catch {
        return [];
      }
    });
}

export function storeObserved(
  tx: CoreDb,
  { from, rows, covered, nextWithinMs }: Observe,
  now: number,
) {
  const put = (key: string, row: unknown) => {
    const value = JSON.stringify(row);
    tx.insert(kv)
      .values({ ns, key, value })
      .onConflictDoUpdate({ target: [kv.ns, kv.key], set: { value } })
      .run();
  };
  const known = sources(tx);
  const last = known.find((each) => each.from === from);
  if (!last && known.length >= maxSources) return null;
  const mine = and(inNs, sql`${kv.key} >= ${`r:${from}/`} and ${kv.key} < ${`r:${from}0`}`);
  if (last && now > last.at + last.nextWithinMs)
    tx.update(kv)
      .set({
        value: sql`json_set(${kv.value}, '$.through', max(json_extract(${kv.value}, '$.at'), ${last.at}))`,
      })
      .where(and(mine, sql`json_extract(${kv.value}, '$.through') is null`))
      .run();
  for (const { id, ...row } of rows) put(`r:${from}/${id}`, row);
  const earlier = last?.fromMs ?? null;
  const fromMs = covered ? Math.min(covered.fromMs, earlier ?? covered.fromMs) : earlier;
  put(`s:${from}`, { at: now, fromMs, nextWithinMs: nextWithinMs ?? 0 });
  tx.delete(kv)
    .where(
      and(
        mine,
        sql`${kv.key} in (select ${kv.key} from ${kv} where ${mine}
        order by json_extract(${kv.value}, '$.at') desc limit -1 offset ${cap})`,
      ),
    )
    .run();
  return rows.length;
}

export function readObserved(db: CoreDb, fromMs: number, toMs: number, asOfMs: number) {
  const alive = sources(db);
  const rows = db
    .select({ key: kv.key, value: kv.value })
    .from(kv)
    .where(
      and(
        inNs,
        sql`${kv.key} like 'r:%' and json_valid(${kv.value}) and
        json_extract(${kv.value}, '$.at') < ${toMs} and
        coalesce(json_extract(${kv.value}, '$.through'), ${asOfMs}) >= ${fromMs}`,
      ),
    )
    .all()
    .map(({ key, value }): Row => {
      const slash = key.indexOf("/");
      const from = key.slice(2, slash);
      const stored = JSON.parse(value) as Omit<
        Row,
        "source" | "from" | "id" | "end" | "through"
      > & {
        through: number | null;
      };
      const source = alive.find((each) => each.from === from);
      const lastMs = source ? source.at + source.nextWithinMs : 0;
      const through =
        stored.through ?? (asOfMs <= lastMs ? asOfMs : Math.max(stored.at, source?.at ?? 0));
      return {
        source: "observed",
        from,
        ...stored,
        id: key.slice(slash + 1),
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
