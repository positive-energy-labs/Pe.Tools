import { documentKeySchema } from "@pe/host-contracts/agent";
import { and, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { z } from "zod";
import { historyKv } from "../history/schema.ts";
import type { AuthorityDb, CoreDb, Sha256 } from "../ports.ts";
import { Refused } from "../services.ts";
import { geometryChunk, pendingGeometry } from "./geometry-schema.ts";
import type { SpaceObservationManifest, VerifiedBlob } from "./observations.ts";

const NS_LINK_MEMORY = "space_link_mem/1";
export type RememberedLinkHit = {
  readonly index: number;
  readonly sha256: Sha256;
  readonly bytes: Uint8Array;
};
const neStr = z.string().min(1);
const linkLookupSchema = z
  .strictObject({
    revitBuild: neStr,
    extractorVersion: neStr,
    sourceDocumentKey: documentKeySchema,
    documentVersion: neStr,
    openWorksets: z.string(),
    keys: z.array(
      z.strictObject({
        sourceDocumentKey: documentKeySchema,
        uniqueId: neStr,
        versionGuid: neStr,
        representation: z.enum(["native-mesh", "native-curves"]),
      }),
    ),
  })
  .refine(
    (q) => q.keys.every((k) => k.sourceDocumentKey === q.sourceDocumentKey),
    "Key sourceDocumentKey mismatch",
  );
const linkKey = (h: string, u: string, v: string, r: string) => `${h}|${JSON.stringify([u, v, r])}`;

// Bound SQL parameters per transaction. A larger indivisible chunk travels alone.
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
  // The incoming bytes were verified where they entered the process. SQLite compares the complete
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
  chunks: ReadonlyMap<Sha256, Uint8Array>,
  expected: ReadonlyMap<string, number>,
) {
  // Chunks arrive already verified against their digests (SpaceCapture.chunks); none is hashed again here.
  for (const [sha, bytes] of chunks)
    if (expected.get(sha) !== bytes.byteLength)
      return yield* new Refused({
        problem: "space.invalid",
        status: 400,
        message: `Chunk ${sha} is not in the manifest`,
      });
  for (const group of batches(chunks, ([, bytes]) => bytes.byteLength))
    yield* authority
      .tx("space.geometry.stage", (tx) =>
        stage(
          tx,
          writer,
          group.map(([sha, bytes]) => ({ sha, bytes })),
        ),
      )
      .pipe(Effect.mapError(unavailable));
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

export function indexLinkMemory(tx: CoreDb, m: SpaceObservationManifest): number {
  const { revitBuild: rb, extractorVersion: ev } = m.replay as Record<string, unknown>;
  if (
    m.origin.kind !== "observed" ||
    !m.chunks.length ||
    typeof rb !== "string" ||
    !rb ||
    typeof ev !== "string" ||
    !ev
  )
    return 0;
  const eligible = new Map<string, readonly [string, string]>();
  for (const s of m.replay.basis.sources) {
    const { linkUniqueId: lid, hostDocumentKey: hdk } = s.placement;
    const { documentKey: dk, openWorksets: ws } = s;
    const dv = s.revision.version;
    if (lid && s.availability === "loaded" && dk && dk !== m.host.key && dv)
      eligible.set(`${hdk}\0${lid}`, [dk, JSON.stringify([rb, ev, dk, dv, ws])]);
  }
  const bySha = new Map(m.chunks.map((c) => [c.sha256 as string, c]));
  const rows = new Map<string, string>();
  for (const src of m.replay.sources) {
    const meta = src.placement.linkUniqueId
      ? eligible.get(`${src.placement.hostDocumentKey}\0${src.placement.linkUniqueId}`)
      : null;
    if (!meta) continue;
    for (const el of src.elements) {
      const c =
        el.outcome === "acquired" && el.reason === "none" && el.chunkSha256
          ? bySha.get(el.chunkSha256)
          : null;
      if (
        c &&
        c.sourceDocumentKey === meta[0] &&
        c.versionGuid &&
        (c.representation === "native-mesh" || c.representation === "native-curves")
      )
        rows.set(
          linkKey(meta[1], c.uniqueId, c.versionGuid, c.representation),
          `${c.sha256}:${c.sizeBytes}`,
        );
    }
  }
  const entries = [...rows].map(([key, value]) => ({ ns: NS_LINK_MEMORY, key, value }));
  const conflict = { target: [historyKv.ns, historyKv.key], set: { value: sql`excluded.value` } };
  for (let i = 0; i < entries.length; i += 200)
    tx.insert(historyKv)
      .values(entries.slice(i, i + 200))
      .onConflictDoUpdate(conflict)
      .returning({ key: historyKv.key })
      .all();
  return rows.size;
}

export const lookupLinkMemory = Effect.fn("Space.lookupLinkMemory")(function* (
  authority: AuthorityDb["Service"],
  raw: unknown,
): Effect.fn.Return<ReadonlyArray<RememberedLinkHit>, Refused> {
  const parsed = linkLookupSchema.safeParse(raw);
  if (!parsed.success)
    return yield* new Refused({
      problem: "space.invalid",
      status: 400,
      message: z.prettifyError(parsed.error),
    });
  const q = parsed.data;
  if (!q.keys.length) return [];
  const head = JSON.stringify([
    q.revitBuild,
    q.extractorVersion,
    q.sourceDocumentKey,
    q.documentVersion,
    q.openWorksets,
  ]);
  const keys = q.keys.map((k) => linkKey(head, k.uniqueId, k.versionGuid, k.representation));
  const found = new Map<string, [Sha256, number]>();
  for (let i = 0; i < keys.length; i += 500) {
    const where = and(
      eq(historyKv.ns, NS_LINK_MEMORY),
      inArray(historyKv.key, keys.slice(i, i + 500)),
    );
    const rows = yield* authority
      .read((db) => db.select().from(historyKv).where(where).all())
      .pipe(Effect.mapError(unavailable));
    for (const r of rows) {
      const m = /^([0-9a-f]{64}):(\d+)$/.exec(r.value);
      if (m && Number(m[2]) > 0) found.set(r.key, [m[1] as Sha256, Number(m[2])]);
    }
  }
  if (!found.size) return [];
  const blobs = yield* readGeometry(authority, new Map(found.values()));
  return keys.flatMap((k, index) => {
    const e = found.get(k);
    const b = e ? blobs.get(e[0]) : null;
    return e && b?.kind === "verified" ? [{ index, sha256: e[0], bytes: b.bytes }] : [];
  });
});
