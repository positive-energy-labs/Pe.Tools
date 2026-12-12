/**
 * Work over `subject` + `work_edit` rows. Every function runs inside the caller's sync
 * `AuthorityDb` transaction; a domain refusal is a returned `Refused`, never a throw.
 */
import { and, eq, lt, max } from "drizzle-orm";
import type { Caller, WorkKey, WorkPath } from "@pe/host-contracts/agent";
import { z } from "zod";
// The desktop pe.db DDL is the one schema (relative: `@pe/host-internal` itself is Node-bound).
import { subject, workEdit } from "../../../host-internal/src/sqlite/schema-work.ts";
import type { CoreDb } from "../ports.ts";
import { Refused, type WorkPut, type WorkRetirement } from "../services.ts";
import {
  canonicalJson,
  changedPaths,
  overlaps,
  sameJson,
  setAt,
  valueAt,
  workAddress,
} from "./json.ts";

/** Retained undo suffix per Work; older edits fall off (their revisions then retire nothing). */
const RETAINED_EDITS = 256;

interface Change {
  readonly path: WorkPath;
  readonly before: unknown;
  readonly after: unknown;
}
interface EditRecord {
  readonly kind: "put" | "undo" | "retire";
  /** Stable author identity (`authorOf`), never a turn credential. */
  readonly author: string;
  readonly changes: ReadonlyArray<Change>;
  readonly press?: string | null;
  readonly label?: string;
  readonly meta?: unknown;
  /** Set when a confirmed Revit write retired a cell this edit staged: undo refuses it. */
  readonly consumedBy?: string;
  readonly undone?: true;
  readonly restores?: number;
  readonly receipt?: string;
}
type Edit = {
  readonly id: number;
  readonly revision: number;
  readonly base: number;
  readonly record: EditRecord;
};
export interface Stored {
  readonly id: number | null;
  readonly doc: unknown;
  readonly revision: number;
}
export interface UnwrappedWork {
  readonly revision: number;
  readonly schemaVersion: number | null;
  readonly doc: unknown;
}

const storedWorkEnvelopeSchema = z
  .object({
    version: z.literal(1),
    schemaVersion: z.number().int().positive().optional(),
    revision: z.number().int().nonnegative(),
    doc: z.unknown(),
  })
  .strict();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const looksLikeWorkEnvelope = (raw: unknown): boolean =>
  isRecord(raw) &&
  "version" in raw &&
  ("doc" in raw || "revision" in raw || "schemaVersion" in raw);

/**
 * Unwrap a `RouteWorkspace` `{ version: 1, schemaVersion?, revision, doc }` envelope stored in
 * `subject.doc_json`. Plain non-envelope Work docs pass through with `fallbackRevision`; malformed
 * envelopes refuse (`work.corrupt`) with zero silent fallback.
 */
export function unwrapStoredWork(raw: unknown, fallbackRevision = 0): UnwrappedWork | Refused {
  if (!looksLikeWorkEnvelope(raw)) {
    return { revision: fallbackRevision, schemaVersion: null, doc: raw };
  }
  const parsed = storedWorkEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    return new Refused({
      problem: "work.corrupt",
      message: `Malformed stored Work envelope: ${z.prettifyError(parsed.error)}`,
      status: 500,
    });
  }
  return {
    revision: parsed.data.revision,
    schemaVersion: parsed.data.schemaVersion ?? null,
    doc: parsed.data.doc,
  };
}

const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, message, status });

/** Who wrote an edit, for "undo your own step": a Pea thread, a person, or the caller itself. */
export const authorOf = (caller: Caller): string => {
  const actor = caller.kind === "page" && caller.initiator ? caller.initiator : caller;
  return actor.kind === "pea"
    ? `pea:${actor.thread}`
    : actor.kind === "human"
      ? `human:${canonicalJson([actor.via, actor.login ?? null, actor.device ?? null])}`
      : `${actor.kind}:${canonicalJson(actor)}`;
};

const where = (key: WorkKey) =>
  and(eq(subject.kind, key.route), eq(subject.scopeKey, workAddress(key)));

export function readWork(db: CoreDb, key: WorkKey): Stored | Refused {
  const row = db
    .select({ id: subject.id, revision: subject.revision, docJson: subject.docJson })
    .from(subject)
    .where(where(key))
    .get();
  if (!row) return { id: null, doc: null, revision: 0 };
  const unwrapped = unwrapStoredWork(JSON.parse(row.docJson) as unknown, row.revision);
  if (unwrapped instanceof Refused) return unwrapped;
  return { id: row.id, doc: unwrapped.doc, revision: unwrapped.revision };
}

const edits = (db: CoreDb, subjectId: number): Edit[] =>
  db
    .select({
      id: workEdit.id,
      revision: workEdit.revision,
      base: workEdit.base,
      json: workEdit.recordJson,
    })
    .from(workEdit)
    .where(eq(workEdit.subjectId, subjectId))
    .orderBy(workEdit.ord)
    .all()
    .map((row) => ({ ...row, record: JSON.parse(row.json) as EditRecord }));

/** Writes the next revision of a Work and appends its edit, in the caller's transaction. */
function commit(
  db: CoreDb,
  key: WorkKey,
  stored: Stored,
  doc: unknown,
  record: EditRecord,
  now: number,
): Stored {
  const docJson = JSON.stringify(doc ?? null);
  const revision = stored.revision + 1;
  const address = workAddress(key);
  const set = {
    revision,
    history: 1,
    sink: address.startsWith("file:") ? ("home-file" as const) : ("work" as const),
    docJson,
    updatedMs: now,
  };
  const { id } = db
    .insert(subject)
    .values({ kind: key.route, scopeKey: address, ...set })
    .onConflictDoUpdate({ target: [subject.kind, subject.scopeKey], set })
    .returning({ id: subject.id })
    .get()!;
  const last = db
    .select({ ord: max(workEdit.ord) })
    .from(workEdit)
    .where(eq(workEdit.subjectId, id))
    .get();
  const ord = (last?.ord ?? -1) + 1;
  db.insert(workEdit)
    .values({
      subjectId: id,
      ord,
      revision,
      base: stored.revision,
      by: record.author,
      recordJson: JSON.stringify(record),
    })
    .returning({ id: workEdit.id })
    .all();
  db.delete(workEdit)
    .where(and(eq(workEdit.subjectId, id), lt(workEdit.ord, ord - RETAINED_EDITS + 1)))
    .returning({ id: workEdit.id })
    .all();
  return { id, doc: JSON.parse(docJson) as unknown, revision };
}

const fence = (stored: Stored, expected: number | undefined) =>
  expected === undefined || expected === stored.revision
    ? null
    : refuse(
        "work.stale",
        `Work is at revision ${stored.revision}, not ${expected}; re-read it first`,
      );

export function putWork(
  db: CoreDb,
  key: WorkKey,
  update: WorkPut,
  caller: Caller,
  now: number,
): Stored | Refused {
  const stored = readWork(db, key);
  if (stored instanceof Refused) return stored;
  const stale = fence(stored, update.expectedRevision);
  if (stale) return stale;
  const doc =
    update.patches !== undefined
      ? update.patches.reduce<unknown>(
          (at, patch) => setAt(at, patch.path, patch.value),
          stored.doc,
        )
      : update.doc;
  if (doc === undefined) return refuse("work.invalid", "A Work document must be JSON", 422);
  const changes = changedPaths(stored.doc, doc).map((path) => ({
    path,
    before: valueAt(stored.doc, path),
    after: valueAt(doc, path),
  }));
  if (!changes.length && stored.id !== null) return stored;
  return commit(
    db,
    key,
    stored,
    doc,
    {
      kind: "put",
      author: authorOf(caller),
      changes,
      ...(update.press !== undefined && { press: update.press }),
      ...(update.label !== undefined && { label: update.label }),
      ...(update.meta !== undefined && { meta: update.meta }),
    },
    now,
  );
}

export function removeWork(
  db: CoreDb,
  key: WorkKey,
  expectedRevision: number | undefined,
): Refused | null {
  const stored = readWork(db, key);
  if (stored instanceof Refused) return stored;
  if (stored.id === null) return null;
  const stale = fence(stored, expectedRevision);
  if (stale) return stale;
  db.delete(workEdit).where(eq(workEdit.subjectId, stored.id)).returning({ id: workEdit.id }).all();
  db.delete(subject).where(eq(subject.id, stored.id)).returning({ id: subject.id }).all();
  return null;
}

const rewrite = (db: CoreDb, edit: Edit, record: EditRecord) =>
  db
    .update(workEdit)
    .set({ recordJson: JSON.stringify(record) })
    .where(eq(workEdit.id, edit.id))
    .returning({ id: workEdit.id })
    .all();

export function undoWork(
  db: CoreDb,
  key: WorkKey,
  options: { readonly expectedRevision?: number; readonly restoreOf?: number },
  caller: Caller,
  now: number,
): Stored | Refused {
  const stored = readWork(db, key);
  if (stored instanceof Refused) return stored;
  if (stored.id === null) return refuse("work.none", "There is no Work to undo", 404);
  const stale = fence(stored, options.expectedRevision);
  if (stale) return stale;
  const author = authorOf(caller);
  const step = edits(db, stored.id)
    .filter(({ record }) => record.kind === "put" && record.author === author && !record.undone)
    .findLast((edit) => options.restoreOf === undefined || edit.revision === options.restoreOf);
  if (!step) return refuse("work.undo-none", "You have no step to undo in this Work");
  if (step.record.consumedBy)
    return refuse(
      "work.undo-consumed",
      `Revit already applied this step (action ${step.record.consumedBy}); it cannot be undone here`,
    );
  if (
    step.record.changes.some((change) => !sameJson(valueAt(stored.doc, change.path), change.after))
  )
    return refuse(
      "work.undo-moved",
      "Someone changed these values after your step; re-read and edit instead",
    );
  const doc = step.record.changes.reduce<unknown>(
    (at, change) => setAt(at, change.path, change.before),
    stored.doc,
  );
  rewrite(db, step, { ...step.record, undone: true });
  return commit(
    db,
    key,
    stored,
    doc,
    {
      kind: "undo",
      author,
      restores: step.revision,
      changes: step.record.changes.map(({ path, before, after }) => ({
        path,
        before: after,
        after: before,
      })),
    },
    now,
  );
}

/**
 * Retires the staged cells a confirmed Revit write consumed (WorkCommit.tla Retire). A path
 * written after `consumedAt` survives untouched, and so does any path whose history no longer
 * reaches back to `consumedAt`: unknown is never retired. `fulfilled` names every confirmed
 * path, so a replay retires nothing twice.
 */
export function retireWork(
  db: CoreDb,
  key: WorkKey,
  retirement: WorkRetirement,
  now: number,
): { readonly revision: number; readonly retired: WorkPath[]; readonly fulfilled: WorkPath[] } {
  const stored = readWork(db, key);
  const fulfilled = retirement.paths.map((path) => [...path]);
  if (stored instanceof Refused || stored.id === null)
    return { revision: 0, retired: [], fulfilled };
  const history = edits(db, stored.id);
  const covered = (history[0]?.base ?? stored.revision) <= retirement.consumedAt;
  const movedSince = (path: WorkPath) =>
    !covered ||
    history.some(
      (edit) =>
        edit.revision > retirement.consumedAt &&
        edit.record.changes.some((c) => overlaps(c.path, path)),
    );
  const retired = fulfilled.filter(
    (path) => valueAt(stored.doc, path) !== undefined && !movedSince(path),
  );
  for (const edit of history)
    if (
      edit.revision <= retirement.consumedAt &&
      edit.record.changes.some((c) => retired.some((path) => overlaps(c.path, path)))
    )
      rewrite(db, edit, { ...edit.record, consumedBy: retirement.receiptId });
  if (!retired.length) return { revision: stored.revision, retired, fulfilled };
  const doc = retired.reduce<unknown>((at, path) => setAt(at, path, undefined), stored.doc);
  const next = commit(
    db,
    key,
    stored,
    doc,
    {
      kind: "retire",
      author: "journal",
      receipt: retirement.receiptId,
      changes: retired.map((path) => ({
        path,
        before: valueAt(stored.doc, path),
        after: undefined,
      })),
    },
    now,
  );
  return { revision: next.revision, retired, fulfilled };
}
