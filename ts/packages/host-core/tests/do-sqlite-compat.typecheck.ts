// tests/do-sqlite-compat.typecheck.ts — compile-only; no runtime import of either driver.
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import type { NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { Effect, Layer, Option, Stream } from "effect";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { eq } from "drizzle-orm";
import {
  AuthorityDb,
  HostConfig,
  HostContributions,
  RevitTransport,
  type CoreDb,
  type Db,
} from "../src/ports.ts";

declare const durable: DrizzleSqliteDODatabase;
declare const node: NodeSQLiteDatabase;
export const fromDurable: CoreDb = durable;
export const fromNode: CoreDb = node;
// A transaction handle is a CoreDb too, so `read` and `tx` callbacks share one type.
node.transaction((tx) => {
  const asCore: CoreDb = tx;
  return asCore;
});

const kv = sqliteTable("kv", { key: text().primaryKey(), n: integer().notNull() });
declare const db: Db;
export const usage = Effect.gen(function* () {
  const authority = yield* AuthorityDb;
  const rows = yield* authority.read((d) => d.select().from(kv).where(eq(kv.key, "a")).all());
  const n: number | undefined = rows[0]?.n;
  const written = yield* authority.tx("kv.bump", (tx) =>
    tx
      .insert(kv)
      .values({ key: "a", n: 1 })
      .onConflictDoUpdate({ target: kv.key, set: { n: 2 } })
      .returning()
      .all(),
  );
  const config = yield* HostConfig;
  const transport = yield* RevitTransport;
  const first = yield* Stream.runHead(transport.roster);
  return { n, written, lane: config.lane, sessions: Option.map(first, (r) => r.sessions.length) };
});
// @ts-expect-error async callbacks are refused at compile time
export const refused = db.tx("bad", async (tx) => tx.select().from(kv).all());
// @ts-expect-error nested transactions are unreachable
export const nested = db.tx("bad", (tx) => tx.transaction(() => 1));
// @ts-expect-error raw run is unreachable
export const raw = db.read((d) => d.run("PRAGMA x"));
export const noContributions = Layer.succeed(HostContributions, HostContributions.none);
export const config = Layer.succeed(HostConfig, {
  serviceName: "t",
  lane: "test",
  buildStamp: null,
  revit: false,
});
