import { isDeepStrictEqual } from "node:util";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { RouteDocumentStore } from "@pe/runtime";
import { emitRuntimeTrace } from "@pe/runtime/trace-port";
import { decodeSafeInteger } from "./open.ts";
import type { PeDb, PeDbConnection } from "./pe-db.ts";
import { documentLineage, hostFact, subject, workEdit } from "./pe-db.schema.ts";
import { yieldEventLoop } from "./yield.ts";

/** The most one saved Work document holds; a larger write is refused before it commits. */
export const MAX_SAVED_BYTES = 16 * 1024 * 1024;
/** A listing reads at most this many documents and this many bytes in total. */
const LIST_ROWS = 2000;
const LIST_BYTES = 32 * 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A Work envelope is stored as its document row plus one `work_edit` row per retained history
 * record; a value without a `history` array is stored
 * whole. `revision` is lifted to its own column for optimistic concurrency.
 */
function split(value: unknown) {
  if (isRecord(value) && Array.isArray(value.history)) {
    const { history, ...doc } = value;
    return { doc, history: history as unknown[], hasHistory: true };
  }
  return { doc: value, history: [] as unknown[], hasHistory: false };
}
const revisionOf = (value: unknown) =>
  isRecord(value) && Number.isSafeInteger(value.revision) && (value.revision as number) >= 0
    ? (value.revision as number)
    : 0;

const editFields = (record: unknown) => {
  const write = isRecord(record) && isRecord(record.write) ? record.write : {};
  const by = isRecord(write.by) && typeof write.by.kind === "string" ? write.by.kind : null;
  return {
    revision: Number.isSafeInteger(write.revision) ? (write.revision as number) : 0,
    base: Number.isSafeInteger(write.base) ? (write.base as number) : 0,
    by,
  };
};

const subjectKey = (kind: string, scopeKey: string) =>
  and(eq(subject.kind, kind), eq(subject.scopeKey, scopeKey));

const subjectRow = (db: PeDbConnection, kind: string, scopeKey: string) =>
  db
    .select({ id: subject.id, history: subject.history, docJson: subject.docJson })
    .from(subject)
    .where(subjectKey(kind, scopeKey))
    .limit(1)
    .get();

/** The stored value exactly as it was written: its document, with its history when it had one. */
export function readSubject(db: PeDbConnection, kind: string, scopeKey: string): unknown {
  const row = subjectRow(db, kind, scopeKey);
  if (!row) return undefined;
  const doc: unknown = JSON.parse(row.docJson);
  if (!row.history) return doc;
  const history = db
    .select({ recordJson: workEdit.recordJson })
    .from(workEdit)
    .where(eq(workEdit.subjectId, row.id))
    .orderBy(workEdit.ord)
    .all()
    .map((edit) => JSON.parse(edit.recordJson) as unknown);
  return { ...(doc as Record<string, unknown>), history };
}

/** Replace one subject's document and retained edits in the caller's transaction. */
export function writeSubject(
  db: PeDbConnection,
  input: {
    readonly kind: string;
    readonly scopeKey: string;
    readonly value: unknown;
    readonly now: number;
  },
): void {
  const { doc, history, hasHistory } = split(input.value);
  const docJson = JSON.stringify(doc);
  if (docJson === undefined) throw Error("Work value is not JSON");
  const edits = history.map((record) => JSON.stringify(record));
  if (
    Buffer.byteLength(docJson) + edits.reduce((n, e) => n + Buffer.byteLength(e), 0) >
    MAX_SAVED_BYTES
  )
    throw Error(
      `Work for ${input.kind} is larger than ${MAX_SAVED_BYTES} bytes; nothing was saved`,
    );
  const set = {
    revision: revisionOf(doc),
    history: hasHistory ? 1 : 0,
    // A file Work (`file:<home>/<path>`) lands in a home file; every other Work in its document.
    sink: input.scopeKey.startsWith("file:") ? ("home-file" as const) : ("work" as const),
    docJson,
    updatedMs: input.now,
  };
  const row = db
    .insert(subject)
    .values({ kind: input.kind, scopeKey: input.scopeKey, ...set })
    .onConflictDoUpdate({ target: [subject.kind, subject.scopeKey], set })
    .returning({ id: subject.id })
    .get();
  db.delete(workEdit).where(eq(workEdit.subjectId, row.id)).run();
  for (const [ord, record] of history.entries())
    db.insert(workEdit)
      .values({ subjectId: row.id, ord, ...editFields(record), recordJson: edits[ord]! })
      .run();
}

export type WorkMove = {
  readonly route: string;
  readonly fromTargetKey: string;
  readonly toTargetKey: string;
  readonly expectedSource: unknown;
};

/**
 * One Save As: compare every source and vacant destination, then rekey every route's `subject`,
 * and record each `document_lineage` event in one `BEGIN IMMEDIATE`
 * transaction. A crash or a refused compare leaves every route at its source (WorkCommit.tla NoSplit).
 */
export function moveSubjects(
  db: PeDb,
  input: { readonly lineages: readonly string[]; readonly moves: readonly WorkMove[] },
  now: number,
  /** Test seam: runs inside the transaction after the rekeys, before `COMMIT`. */
  beforeCommit?: () => void,
): boolean {
  if (!input.moves.length || !input.lineages.length) return false;
  return db.transaction("work.save-as", (tx) => {
    for (const { route, fromTargetKey, toTargetKey, expectedSource } of input.moves) {
      if (expectedSource == null || fromTargetKey === toTargetKey) return false;
      if (subjectRow(tx, route, toTargetKey)) return false;
      if (!isDeepStrictEqual(readSubject(tx, route, fromTargetKey), expectedSource)) return false;
    }
    for (const { route, fromTargetKey, toTargetKey } of input.moves)
      tx.update(subject)
        .set({ scopeKey: toTargetKey, updatedMs: now })
        .where(subjectKey(route, fromTargetKey))
        .run();
    for (const lineageId of input.lineages)
      tx.insert(documentLineage)
        .values({ lineageId, landedMs: now })
        .onConflictDoNothing({ target: documentLineage.lineageId })
        .run();
    beforeCommit?.();
    return true;
  });
}

/**
 * Work over `pe.db`. Every operation is one transaction on the host's one connection, so no reader
 * ever sees a half-moved Save As and no move record outlives its own commit.
 */
/** `open` runs on each use, so a `pe.db` that cannot open fails that use and the next retries. */
export function peDbRouteDocumentStore(
  open: () => PeDb,
  now: () => number = Date.now,
  onWorkFact?: (targetKey: string, seq: number) => void,
): RouteDocumentStore {
  const trace = {};
  return {
    retireRoutes: async (routes) => {
      if (!routes.size) return;
      await open().write("work.retire-routes", (tx) => {
        for (const route of routes) tx.delete(subject).where(eq(subject.kind, route)).run();
      });
    },
    getState: async ({ targetKey, route }) => readSubject(open().db, route, targetKey) ?? null,
    landedMoves: async () =>
      open()
        .db.select({ lineageId: documentLineage.lineageId })
        .from(documentLineage)
        .where(isNull(documentLineage.settledMs))
        .orderBy(documentLineage.landedMs)
        .all()
        .map((row) => row.lineageId),
    settleMove: async (lineage) => {
      await open().write("work.settle-lineage", (tx) =>
        tx
          .update(documentLineage)
          .set({ settledMs: now() })
          .where(and(eq(documentLineage.lineageId, lineage), isNull(documentLineage.settledMs)))
          .run(),
      );
    },
    moveState: async (input) => {
      const moved = moveSubjects(open(), input, now());
      // A move is one synchronous transaction: yield after it, as every `PeDb.write` does.
      await yieldEventLoop();
      if (moved)
        emitRuntimeTrace(trace, () => ({
          kind: "work-move",
          phase: "commit",
          routes: input.moves.map(({ route }) => route),
        }));
      return moved;
    },
    setState: async ({ targetKey, route, value, rejected }) => {
      // Work its current decoder rejects reads as absent and stays as stored until the next
      // save replaces it (the owner's 2026-12-01 ruling): a rejection deletes nothing.
      if (value == null && rejected) return;
      const seq = open().transaction("work.set", (tx) => {
        if (value != null)
          writeSubject(tx, { kind: route, scopeKey: targetKey, value, now: now() });
        else tx.delete(subject).where(subjectKey(route, targetKey)).run();
        const revision = value == null ? 0 : revisionOf(split(value).doc);
        return tx
          .insert(hostFact)
          .values({
            kind: "work",
            payloadJson: JSON.stringify({ kind: "work", key: targetKey, revision }),
            createdMs: now(),
          })
          .returning({ seq: hostFact.seq })
          .get()?.seq;
      });
      if (seq !== undefined) onWorkFact?.(targetKey, seq);
      await yieldEventLoop();
    },
    listState: async () => {
      const db = open().db;
      const rows = db
        .select({
          kind: subject.kind,
          scopeKey: subject.scopeKey,
          bytes: sql`length(cast(${subject.docJson} as blob)) + coalesce(
          (select sum(length(cast(${workEdit.recordJson} as blob))) from ${workEdit}
            where ${workEdit.subjectId} = ${subject.id}), 0)`.mapWith(decodeSafeInteger),
        })
        .from(subject)
        .orderBy(subject.id)
        .limit(LIST_ROWS + 1)
        .all();
      const records: { targetKey: string; route: string; value: unknown }[] = [];
      let truncated = rows.length > LIST_ROWS;
      let bytes = 0;
      for (const row of rows.slice(0, LIST_ROWS)) {
        if (bytes + row.bytes > LIST_BYTES) {
          truncated = true;
          break;
        }
        bytes += row.bytes;
        const value = readSubject(db, row.kind, row.scopeKey);
        if (value != null) records.push({ targetKey: row.scopeKey, route: row.kind, value });
      }
      return { records, truncated };
    },
  };
}
