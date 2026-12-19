import { and, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { AuthorityDb, CoreDb, Sha256 } from "../ports.ts";
import { Refused } from "../services.ts";
import { geometryChunk, pendingGeometry } from "./geometry-schema.ts";
import type { VerifiedBlob } from "./observations.ts";

// Bound SQL parameters, copying and in-flight hashes. A larger indivisible chunk travels alone.
function* batches<T>(items: Iterable<T>, size: (item: T) => number) {
  let group: T[] = [];
  let total = 0;
  for (const item of items) {
    const n = size(item);
    if (group.length && (group.length === 128 || total + n > 1024 * 1024)) {
      yield group;
      group = [];
      total = 0;
    }
    group.push(item);
    total += n;
  }
  if (group.length) yield group;
}

const unavailable = () =>
  new Refused({
    problem: "space.unavailable",
    status: 503,
    message: "Space geometry storage is unavailable",
  });
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<Sha256> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (n) => hex[n]).join("") as Sha256;
}

type Row = typeof geometryChunk.$inferInsert;
const retained = (db: CoreDb, keys: Sha256[]) =>
  and(
    inArray(geometryChunk.sha, keys),
    notInArray(geometryChunk.sha, db.select({ sha: pendingGeometry.sha }).from(pendingGeometry)),
  );

function stage(tx: CoreDb, writer: string, rows: Row[]) {
  const keys = rows.map((r) => r.sha);
  // A committed digest needs no claim, including when a damaged payload is repaired.
  const committed = new Set(
    tx
      .select({ sha: geometryChunk.sha })
      .from(geometryChunk)
      .where(retained(tx, keys))
      .all()
      .map((row) => row.sha),
  );
  // The incoming bytes were hashed before entering this transaction. SQLite compares the complete
  // payload, so a same-size corruption is repaired and a hit does not dirty the WAL.
  const incoming = sql`excluded.bytes`;
  tx.insert(geometryChunk)
    .values(rows)
    .onConflictDoUpdate({
      target: geometryChunk.sha,
      set: { bytes: incoming },
      setWhere: ne(geometryChunk.bytes, incoming),
    })
    .returning({ sha: geometryChunk.sha })
    .all();
  const claims = keys.filter((sha) => !committed.has(sha)).map((sha) => ({ sha, writer }));
  if (claims.length)
    tx.insert(pendingGeometry).values(claims).returning({ sha: pendingGeometry.sha }).all();
}

export const stageGeometry = Effect.fn("Space.stageGeometry")(function* (
  authority: AuthorityDb["Service"],
  writer: string,
  chunks: ReadonlyArray<Uint8Array>,
  expected: ReadonlyMap<string, number>,
) {
  const remaining = new Map(expected);
  for (const group of batches(chunks, (b) => b.byteLength)) {
    const rows = yield* Effect.tryPromise({
      try: () =>
        Promise.all(
          group.map(async (src) => {
            const bytes = new Uint8Array(src);
            return { sha: await digest(bytes), bytes };
          }),
        ),
      catch: unavailable,
    });
    for (const { sha, bytes } of rows) {
      if (remaining.get(sha) !== bytes.byteLength)
        return yield* new Refused({
          problem: "space.invalid",
          status: 400,
          message: `Chunk ${sha} is not in the manifest`,
        });
      remaining.delete(sha);
    }
    yield* authority
      .tx("space.geometry.stage", (tx) => stage(tx, writer, rows))
      .pipe(Effect.mapError(unavailable));
  }
});

const claimed = (tx: CoreDb, writer: string) =>
  tx
    .select({ sha: pendingGeometry.sha })
    .from(pendingGeometry)
    .where(eq(pendingGeometry.writer, writer));

/** Executed in the observation transaction, including an idempotent republish after a missing row. */
export function retainGeometry(tx: CoreDb, writer: string) {
  tx.delete(pendingGeometry)
    .where(inArray(pendingGeometry.sha, claimed(tx, writer)))
    .returning({ sha: pendingGeometry.sha })
    .all();
}

export function abandonGeometry(authority: AuthorityDb["Service"], writer: string) {
  // A failed cleanup leaves its durable claims for boot. Preserve the original publication failure.
  return authority
    .tx("space.geometry.abandon", (tx) => {
      // Reclaim only bytes which no other active writer or committed observation can still use.
      const others = tx
        .select({ sha: pendingGeometry.sha })
        .from(pendingGeometry)
        .where(ne(pendingGeometry.writer, writer));
      tx.delete(geometryChunk)
        .where(
          and(
            inArray(geometryChunk.sha, claimed(tx, writer)),
            notInArray(geometryChunk.sha, others),
          ),
        )
        .returning({ sha: geometryChunk.sha })
        .all();
      tx.delete(pendingGeometry)
        .where(eq(pendingGeometry.writer, writer))
        .returning({ sha: pendingGeometry.sha })
        .all();
    })
    .pipe(Effect.ignore({ log: true, message: "Space geometry cleanup deferred to restart" }));
}

export const readGeometry = Effect.fn("Space.readGeometry")(function* (
  authority: AuthorityDb["Service"],
  refs: Iterable<[Sha256, number]>,
) {
  const verified = new Map<Sha256, VerifiedBlob>();
  for (const group of batches(refs, ([, n]) => n)) {
    const rows = yield* authority
      .read((db) =>
        db
          .select()
          .from(geometryChunk)
          .where(
            retained(
              db,
              group.map(([sha]) => sha),
            ),
          )
          .all(),
      )
      .pipe(Effect.mapError(unavailable));
    const found = new Map(rows.map((r) => [r.sha, r.bytes]));
    yield* Effect.tryPromise({
      try: () =>
        Promise.all(
          group.map(async ([sha, size]) => {
            const row = found.get(sha);
            if (!row) {
              verified.set(sha, { kind: "missing" });
              return;
            }
            const bytes = new Uint8Array(row);
            if (bytes.byteLength !== size || (await digest(bytes)) !== sha)
              verified.set(sha, { kind: "corrupt" });
            else verified.set(sha, { kind: "verified", bytes });
          }),
        ),
      catch: unavailable,
    });
  }
  return verified;
});
