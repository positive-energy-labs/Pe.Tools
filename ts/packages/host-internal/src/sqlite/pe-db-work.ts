import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import type { RouteDocumentStore } from "@pe/runtime";
import { emitRuntimeTrace } from "@pe/runtime/trace-port";
import type { PeDb } from "./pe-db.ts";
import { yieldEventLoop } from "./yield.ts";

/** The most one saved Work document holds; a larger write is refused before it commits. */
export const MAX_SAVED_BYTES = 16 * 1024 * 1024;
/** A listing reads at most this many documents and this many bytes in total. */
const LIST_ROWS = 2000;
const LIST_BYTES = 32 * 1024 * 1024;

type SubjectRow = {
  readonly id: number;
  readonly revision: number;
  readonly history: number;
  readonly doc_json: string;
};
type EditRow = { readonly record_json: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A Work envelope is stored as its document row plus one `work_edit` row per retained history
 * record (with its patch paths in `work_edit_path`); a value without a `history` array is stored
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
  const paths = Array.isArray(write.patches)
    ? write.patches.flatMap((patch: unknown) =>
        isRecord(patch) && Array.isArray(patch.path) ? [JSON.stringify(patch.path)] : [],
      )
    : [];
  return {
    revision: Number.isSafeInteger(write.revision) ? (write.revision as number) : 0,
    base: Number.isSafeInteger(write.base) ? (write.base as number) : 0,
    by,
    paths: [...new Set(paths)],
  };
};

const subjectRow = (raw: DatabaseSync, kind: string, scopeKey: string) =>
  raw
    .prepare("SELECT id, revision, history, doc_json FROM subject WHERE kind = ? AND scope_key = ?")
    .get(kind, scopeKey) as SubjectRow | undefined;

/** The stored value exactly as it was written: its document, with its history when it had one. */
export function readSubject(raw: DatabaseSync, kind: string, scopeKey: string): unknown {
  const row = subjectRow(raw, kind, scopeKey);
  if (!row) return undefined;
  const doc: unknown = JSON.parse(row.doc_json);
  if (!row.history) return doc;
  const history = (
    raw
      .prepare("SELECT record_json FROM work_edit WHERE subject_id = ? ORDER BY ord")
      .all(row.id) as unknown as EditRow[]
  ).map((edit) => JSON.parse(edit.record_json) as unknown);
  return { ...(doc as Record<string, unknown>), history };
}

/** Replace one subject's document and retained edits in the caller's transaction. */
export function writeSubject(
  raw: DatabaseSync,
  input: {
    readonly kind: string;
    readonly scopeKey: string;
    readonly value: unknown;
    readonly sink?: "work" | "home-file";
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
  const row = raw
    .prepare(
      `INSERT INTO subject (kind, scope_key, revision, history, sink, doc_json, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (kind, scope_key) DO UPDATE SET
         revision = excluded.revision, history = excluded.history, sink = excluded.sink,
         doc_json = excluded.doc_json, updated_ms = excluded.updated_ms
       RETURNING id`,
    )
    .get(
      input.kind,
      input.scopeKey,
      revisionOf(doc),
      hasHistory ? 1 : 0,
      input.sink ?? "work",
      docJson,
      input.now,
    ) as { readonly id: number };
  raw.prepare("DELETE FROM work_edit WHERE subject_id = ?").run(row.id);
  const insertEdit = raw.prepare(
    "INSERT INTO work_edit (subject_id, ord, revision, base, by, record_json) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
  );
  const insertPath = raw.prepare(
    "INSERT OR IGNORE INTO work_edit_path (edit_id, path_json) VALUES (?, ?)",
  );
  history.forEach((record, ord) => {
    const fields = editFields(record);
    const edit = insertEdit.get(
      row.id,
      ord,
      fields.revision,
      fields.base,
      fields.by,
      edits[ord]!,
    ) as { readonly id: number };
    for (const path of fields.paths) insertPath.run(edit.id, path);
  });
}

/** The document key a document-bound Work address (`workKey`: `<route>/document:<key>`) names. */
const documentOf = (targetKey: string) => /^[^/]+\/document:(.+)$/.exec(targetKey)?.[1] ?? null;

export type WorkMove = {
  readonly route: string;
  readonly fromTargetKey: string;
  readonly toTargetKey: string;
  readonly expectedSource: unknown;
};

/**
 * One Save As: compare every source and vacant destination, then rekey every route's `subject`,
 * the document's `place`, and record each `document_lineage` event in one `BEGIN IMMEDIATE`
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
  return db.transaction("work.save-as", (raw) => {
    for (const { route, fromTargetKey, toTargetKey, expectedSource } of input.moves) {
      if (expectedSource == null || fromTargetKey === toTargetKey) return false;
      if (subjectRow(raw, route, toTargetKey)) return false;
      if (!isDeepStrictEqual(readSubject(raw, route, fromTargetKey), expectedSource)) return false;
    }
    const rekey = raw.prepare(
      "UPDATE subject SET scope_key = ?, updated_ms = ? WHERE kind = ? AND scope_key = ?",
    );
    const places = new Map<string, string>();
    for (const { route, fromTargetKey, toTargetKey } of input.moves) {
      rekey.run(toTargetKey, now, route, fromTargetKey);
      const from = documentOf(fromTargetKey);
      const to = documentOf(toTargetKey);
      if (from !== null && to !== null) places.set(from, to);
    }
    const movePlace = raw.prepare(
      `INSERT INTO place (document_key, title, path, lifetime, updated_ms)
       SELECT ?, title, path, lifetime, ? FROM place WHERE document_key = ?
       ON CONFLICT (document_key) DO UPDATE SET
         title = excluded.title, path = excluded.path, lifetime = excluded.lifetime,
         updated_ms = excluded.updated_ms`,
    );
    const dropPlace = raw.prepare("DELETE FROM place WHERE document_key = ?");
    for (const [from, to] of places) {
      movePlace.run(to, now, from);
      dropPlace.run(from);
    }
    const landed = raw.prepare(
      "INSERT INTO document_lineage (lineage_id, landed_ms) VALUES (?, ?) ON CONFLICT (lineage_id) DO NOTHING",
    );
    for (const lineage of input.lineages) landed.run(lineage, now);
    beforeCommit?.();
    return true;
  });
}

/** Record where a document key was last seen open; Save As carries it to the successor key. */
export function recordPlace(
  db: PeDb,
  place: {
    readonly documentKey: string;
    readonly title?: string | null;
    readonly path?: string | null;
    readonly lifetime?: string | null;
  },
  now: number,
): void {
  db.transaction("place", (raw) =>
    raw
      .prepare(
        `INSERT INTO place (document_key, title, path, lifetime, updated_ms) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (document_key) DO UPDATE SET title = excluded.title, path = excluded.path,
           lifetime = excluded.lifetime, updated_ms = excluded.updated_ms`,
      )
      .run(place.documentKey, place.title ?? null, place.path ?? null, place.lifetime ?? null, now),
  );
}

/**
 * Work over `pe.db`. Every operation is one transaction on the host's one connection, so no reader
 * ever sees a half-moved Save As and no move record outlives its own commit.
 */
/** `open` runs on each use, so a `pe.db` that cannot open fails that use and the next retries. */
export function peDbRouteDocumentStore(
  open: () => PeDb,
  now: () => number = Date.now,
): RouteDocumentStore {
  const trace = {};
  return {
    retireRoutes: async (routes) => {
      if (!routes.size) return;
      await open().write("work.retire-routes", (raw) => {
        const drop = raw.prepare("DELETE FROM subject WHERE kind = ?");
        for (const route of routes) drop.run(route);
      });
    },
    getState: async ({ targetKey, route }) => readSubject(open().raw, route, targetKey) ?? null,
    landedMoves: async () =>
      (
        open()
          .raw.prepare(
            "SELECT lineage_id FROM document_lineage WHERE settled_ms IS NULL ORDER BY landed_ms",
          )
          .all() as unknown as { readonly lineage_id: string }[]
      ).map((row) => row.lineage_id),
    settleMove: async (lineage) => {
      await open().write("work.settle-lineage", (raw) =>
        raw
          .prepare(
            "UPDATE document_lineage SET settled_ms = ? WHERE lineage_id = ? AND settled_ms IS NULL",
          )
          .run(now(), lineage),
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
      await open().write("work.set", (raw) => {
        if (value != null)
          writeSubject(raw, { kind: route, scopeKey: targetKey, value, now: now() });
        else
          raw.prepare("DELETE FROM subject WHERE kind = ? AND scope_key = ?").run(route, targetKey);
        // The Work's change joins the host's publication order in its own commit (`/feed`).
        const revision = value == null ? 0 : revisionOf(split(value).doc);
        raw
          .prepare("INSERT INTO host_fact (kind, payload_json, created_ms) VALUES ('work', ?, ?)")
          .run(JSON.stringify({ kind: "work", key: targetKey, revision }), now());
      });
    },
    listState: async () => {
      const rows = open()
        .raw.prepare(
          `SELECT kind, scope_key, length(doc_json)
             + coalesce((SELECT sum(length(record_json)) FROM work_edit WHERE subject_id = subject.id), 0) AS bytes
           FROM subject ORDER BY id LIMIT ?`,
        )
        .all(LIST_ROWS + 1) as unknown as {
        readonly kind: string;
        readonly scope_key: string;
        readonly bytes: number;
      }[];
      const records: { targetKey: string; route: string; value: unknown }[] = [];
      let truncated = rows.length > LIST_ROWS;
      let bytes = 0;
      for (const row of rows.slice(0, LIST_ROWS)) {
        if (bytes + row.bytes > LIST_BYTES) {
          truncated = true;
          break;
        }
        bytes += row.bytes;
        const value = readSubject(open().raw, row.kind, row.scope_key);
        if (value != null) records.push({ targetKey: row.scope_key, route: row.kind, value });
      }
      return { records, truncated };
    },
  };
}
