/**
 * The one owner of `subject` + `work_edit` rows (a repo guard holds every other module to it).
 * `subject.doc_json` is the bare Work document; each `work_edit` row is one `WorkEditRecord`.
 * Every function runs inside the caller's sync `AuthorityDb` transaction; a domain refusal is a
 * returned `Refused`, never a throw.
 */
import { and, asc, eq, inArray, isNull, lt, desc, ne, sql } from "drizzle-orm";
import {
  shellTimelineActor,
  isRecord,
  type ActionReceipt,
  workEditRecordSchema,
  type Caller,
  type DocumentKey,
  type RouteStatePatch,
  type WorkEdit,
  type WorkEditRecord,
  type WorkKey,
  type WorkPath,
} from "@pe/host-contracts/agent";
// The desktop pe.db DDL is the one schema (relative: `@pe/host-internal` itself is Node-bound).
import { documentLineage } from "../../../host-internal/src/sqlite/schema-revit.ts";
import { subject, workEdit } from "../../../host-internal/src/sqlite/schema-work.ts";
import { workAuthor } from "../identity.ts";
import { projectWorks, restored, RETAINED_EDITS } from "./work-timeline.ts";
import type { CoreDb } from "../ports.ts";
import { Refused, type WorkPut, type WorkRetirement, type WorkRoutes } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { canonicalJson, overlaps, sameJson, setAt, valueAt, workAddress } from "./json.ts";

/** Retained edits per Work; older edits fall off (their revisions then retire nothing). */
/**
 * A key that held Work and now holds none (its Work moved by Save As, or its route retired). The
 * row stays so the key's revisions never repeat: a retirement bound to an earlier Work at this key
 * (`consumedAt`) can then never match a later one (ABA, P-113).
 */
const VACANT = "null";

type Routes = Pick<WorkRoutes["Service"], "check" | "schemaVersion" | "defaults">;
type Change = WorkEditRecord["changes"][number];
/** A stored edit with its row id and its author (`work_edit.by`, for own-step undo). */
type Row = WorkEdit & { readonly id: number };
export interface Stored {
  readonly id: number | null;
  readonly doc: unknown;
  readonly revision: number;
  /** The highest revision this key ever held; the next write is `floor + 1`, never reused. */
  readonly floor: number;
}

const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, message, status });

/** Action retry and alternative ownership follow the initiator. Work undo uses workAuthor. */
const actingFor = (caller: Caller): Caller =>
  caller.kind === "page" && caller.initiator ? caller.initiator : caller;

export const authorOf = (caller: Caller): string => {
  const actor = actingFor(caller);
  return actor.kind === "pea"
    ? `pea:${actor.thread}`
    : actor.kind === "human"
      ? `human:${canonicalJson([actor.via, actor.login ?? null, actor.device ?? null])}`
      : `${actor.kind}:${canonicalJson(actor)}`;
};

// Earlier Page writes could be flattened to Pea. Only an exact person tuple is recoverable.
function storedAuthor(stamp: string | null, record: WorkEditRecord) {
  const actor = record.actor;
  const author = workAuthor(actor);
  if (!author) return null;
  if (actor.kind === "human" && stamp === authorOf(actor)) return author.key;
  return stamp === author.key ? stamp : null;
}

const where = (key: WorkKey) =>
  and(eq(subject.kind, key.route), eq(subject.scopeKey, workAddress(key)));

const subjectRow = (db: CoreDb, key: WorkKey) =>
  db
    .select({
      id: subject.id,
      revision: subject.revision,
      schemaVersion: subject.schemaVersion,
      docJson: subject.docJson,
    })
    .from(subject)
    .where(where(key))
    .get();

/**
 * The Work as stored, or absent at revision 0. A vacant key, or a row written under another schema
 * stamp than the route's current one, reads as absent (no migration): the next put replaces it and
 * its edits, numbering on from the key's `floor`.
 */
export function readWork(db: CoreDb, key: WorkKey, routes: Routes): Stored {
  const row = subjectRow(db, key);
  const floor = row?.revision ?? 0;
  if (!row || row.docJson === VACANT || row.schemaVersion !== routes.schemaVersion(key.route))
    return { id: null, doc: null, revision: 0, floor };
  return { id: row.id, doc: JSON.parse(row.docJson) as unknown, revision: row.revision, floor };
}

const rows = (db: CoreDb, subjectId: number): Row[] =>
  db
    .select({
      id: workEdit.id,
      revision: workEdit.revision,
      base: workEdit.base,
      author: workEdit.by,
      json: workEdit.recordJson,
    })
    .from(workEdit)
    .where(eq(workEdit.subjectId, subjectId))
    .orderBy(workEdit.ord)
    .all()
    .map(({ id, revision, base, author, json }) => {
      const record = workEditRecordSchema.parse(JSON.parse(json));
      return { id, revision, base, author: storedAuthor(author, record), record };
    });

/** The Work's retained edits, oldest first; none when the Work reads as absent. */
export function workHistory(db: CoreDb, stored: Stored): WorkEdit[] {
  return stored.id === null ? [] : rows(db, stored.id).map(({ id: _, ...edit }) => edit);
}

/** Writes the next revision of a Work and appends its edit, in the caller's transaction. */
function commit(
  db: CoreDb,
  key: WorkKey,
  stored: Stored,
  doc: unknown,
  record: WorkEditRecord,
  author: string | null,
  routes: Routes,
): Stored {
  const docJson = JSON.stringify(doc);
  const revision = stored.floor + 1;
  const address = workAddress(key);
  const set = {
    revision,
    schemaVersion: routes.schemaVersion(key.route),
    sink: address.startsWith("file:") ? ("home-file" as const) : ("work" as const),
    docJson,
    updatedMs: record.at,
  };
  const { id } = db
    .insert(subject)
    .values({ kind: key.route, scopeKey: address, ...set })
    .onConflictDoUpdate({ target: [subject.kind, subject.scopeKey], set })
    .returning({ id: subject.id })
    .get()!;
  // A Work that read as absent (vacant, or another schema stamp) starts its history over.
  if (stored.id === null)
    db.delete(workEdit).where(eq(workEdit.subjectId, id)).returning({ id: workEdit.id }).all();
  const last = db
    .select({ ord: workEdit.ord, by: workEdit.by, json: workEdit.recordJson })
    .from(workEdit)
    .where(eq(workEdit.subjectId, id))
    .orderBy(desc(workEdit.ord))
    .limit(1)
    .get();
  if (record.kind === "apply" && record.press && last?.by === author) {
    const previous = JSON.parse(last.json) as WorkEditRecord;
    if (previous.kind === "apply" && previous.changes.length && previous.press === record.press)
      record.continues = true;
  }
  const ord = (last?.ord ?? -1) + 1;
  db.insert(workEdit)
    .values({
      subjectId: id,
      ord,
      revision,
      base: stored.floor,
      by: author,
      recordJson: JSON.stringify(workEditRecordSchema.parse(record)),
    })
    .returning({ id: workEdit.id })
    .all();
  db.delete(workEdit)
    .where(and(eq(workEdit.subjectId, id), lt(workEdit.ord, ord - RETAINED_EDITS + 1)))
    .returning({ id: workEdit.id })
    .all();
  return { id, doc: JSON.parse(docJson) as unknown, revision, floor: revision };
}

const fence = (stored: Stored, expected: number | undefined) =>
  expected === undefined || expected === stored.revision
    ? null
    : refuse(
        "work.stale",
        `Work is at revision ${stored.revision}, not ${expected}; re-read it first`,
      );

/** New maps are containers, never a claim on all future siblings. A stamped edit,
 * finding or exclusion is indivisible, as are arrays and explicit nulls. */
function changesBetween(
  before: unknown,
  after: unknown,
  path: WorkPath = [],
  created?: number,
): Change[] {
  const atomic =
    path.at(-1) === "edit" ||
    (path.length === 2 && (path[0] === "excluded" || path[0] === "findings"));
  if (
    !atomic &&
    (isRecord(before) || before === undefined) &&
    (isRecord(after) || after === undefined)
  ) {
    const left = before ?? {},
      right = after ?? {};
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    if (keys.size)
      return [...keys]
        .sort()
        .flatMap((k) =>
          changesBetween(
            valueAt(left, [k]),
            valueAt(right, [k]),
            [...path, k],
            created ?? (before === undefined ? path.length : undefined),
          ),
        );
  }
  return sameJson(before, after)
    ? []
    : [{ path: [...path], before, after, ...(created && { created }) }];
}

/**
 * Every put, or none: each is fenced, applied and checked before the first row is written, so one
 * refusal leaves every Work exactly as it was. A key may appear once.
 */
export function putWorks(
  db: CoreDb,
  puts: ReadonlyArray<{ readonly key: WorkKey; readonly update: WorkPut }>,
  caller: Caller,
  routes: Routes,
  now: number,
): Stored[] | Refused {
  const author = workAuthor(caller);
  if (!author) return refuse("work.author", "Work needs an identified writer", 403);
  if (new Set(puts.map(({ key }) => workAddress(key))).size !== puts.length)
    return refuse("work.invalid", "One publication names each Work once", 422);
  // A validated next revision of each Work, not yet written; no record when nothing changed.
  const prepared: { key: WorkKey; stored: Stored; doc: unknown; record: WorkEditRecord | null }[] =
    [];
  for (const { key, update } of puts) {
    const stored = readWork(db, key, routes);
    const stale = fence(stored, update.expectedRevision);
    if (stale) return stale;
    const prior = stored.id === null ? routes.defaults(key.route) : stored.doc;
    const doc =
      update.patches !== undefined
        ? update.patches.reduce<unknown>((at, patch) => setAt(at, patch.path, patch.value), prior)
        : update.doc;
    // `null` is a vacant key's mark, never a Work document.
    if (doc === undefined || doc === null)
      return refuse("work.invalid", "A Work document must be a JSON value other than null", 422);
    const invalid = routes.check(key.route, doc);
    if (invalid) return invalid;
    const changes = changesBetween(prior, doc);
    const unchanged = !changes.length && stored.id !== null;
    prepared.push({
      key,
      stored,
      doc,
      record: unchanged
        ? null
        : {
            kind: update.kind ?? "apply",
            actor: shellTimelineActor(caller),
            at: now,
            changes,
            ...(update.press !== undefined && { press: update.press }),
            ...(update.label !== undefined && { label: update.label }),
            ...(update.meta !== undefined && { meta: update.meta as WorkEditRecord["meta"] }),
            ...(update.receipt !== undefined && { receipt: update.receipt }),
          },
    });
  }
  return prepared.map(({ key, stored, doc, record }) =>
    record ? commit(db, key, stored, doc, record, author.key, routes) : stored,
  );
}

const rewrite = (db: CoreDb, edit: Row, record: WorkEditRecord) =>
  db
    .update(workEdit)
    .set({ recordJson: JSON.stringify(record) })
    .where(eq(workEdit.id, edit.id))
    .returning({ id: workEdit.id })
    .all();

/**
 * Steps one edit back (an undo, or a redo of a restore): writes each change's `before` over its
 * `after`. `restoreOf` names the edit; omitted, the caller's own latest live `apply`. The Timeline
 * chooses which step; this enforces the fence, that no confirmed Revit write consumed it, that no
 * later publication touched its paths, and that its values have not moved since.
 */
export function restoreWork(
  db: CoreDb,
  key: WorkKey,
  options: {
    readonly expectedRevision?: number;
    readonly restoreOf?: number;
    readonly inverse?: readonly RouteStatePatch[];
  },
  caller: Caller,
  routes: Routes,
  now: number,
  receipts: readonly ActionReceipt[],
): Stored | Refused {
  const stored = readWork(db, key, routes);
  if (stored.id === null) return refuse("work.none", "There is no Work to undo", 404);
  const stale = fence(stored, options.expectedRevision);
  if (stale) return stale;
  const author = workAuthor(caller);
  if (!author) return refuse("work.author", "Work needs an identified writer", 403);
  const history = rows(db, stored.id);
  const part = projectWorks([{ key, ...stored, edits: history }], receipts, author.key);
  const revision = options.restoreOf ?? part.undo?.plan?.revisions[0];
  const step = history.find((e) => e.revision === revision && e.author === author.key);
  if (step?.record.consumedBy)
    return refuse(
      "work.undo-consumed",
      `Revit already applied this step (action ${step.record.consumedBy})`,
    );
  const candidate = [part.undo, part.redo].find((c) => c?.plan?.revisions[0] === revision);
  if (!step || !candidate) return refuse("work.undo-none", "This is not your next Timeline step");
  if (candidate.refusal) return refuse("work.undo-moved", candidate.refusal);
  if (
    options.inverse &&
    !sameJson(
      options.inverse,
      step.record.changes.map(({ path, before }) => ({ path, value: before })),
    )
  )
    return refuse("work.undo-moved", "This inverse does not match the recorded change");
  const doc = restored(stored.doc, step);
  if (doc == null) return refuse("work.undo-moved", "Work changed since this step");
  const invalid = routes.check(key.route, doc);
  if (invalid) return invalid;
  rewrite(db, step, { ...step.record, undone: true });
  return commit(
    db,
    key,
    stored,
    doc,
    {
      kind: "restore",
      actor: shellTimelineActor(caller),
      at: now,
      restores: step.revision,
      changes: changesBetween(stored.doc, doc),
    },
    author.key,
    routes,
  );
}

/**
 * Retires the staged cells a confirmed Revit write consumed (WorkCommit.tla Retire), in the
 * journal's settle transaction only. A path written after `consumedAt` survives untouched, and so
 * does any path whose history no longer reaches back to `consumedAt`: unknown is never retired.
 * Every consumed edit is stamped with the receipt, so no restore can undo it. `fulfilled` names
 * every confirmed path, so a replay retires nothing twice.
 */
export function retireWork(
  db: CoreDb,
  key: WorkKey,
  retirement: WorkRetirement,
  caller: Caller,
  routes: Routes,
  now: number,
): { readonly revision: number; readonly retired: WorkPath[]; readonly fulfilled: WorkPath[] } {
  const stored = readWork(db, key, routes);
  const fulfilled = retirement.paths.map((path) => [...path]);
  if (stored.id === null) return { revision: 0, retired: [], fulfilled };
  const history = rows(db, stored.id);
  const covered = (history[0]?.base ?? stored.revision) <= retirement.consumedAt;
  const movedSince = (path: WorkPath) =>
    !covered ||
    history.some(
      (edit) =>
        edit.revision > retirement.consumedAt &&
        edit.record.changes.some((c) => overlaps(c.path, path)),
    );
  const retired = fulfilled.filter((path, i) => {
    const cur = valueAt(stored.doc, path);
    if (cur === undefined || movedSince(path)) return false;
    const expectedHash = retirement.valueHashes?.[i];
    return expectedHash === undefined || sha256Hex(canonicalJson(cur)) === expectedHash;
  });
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
      actor: shellTimelineActor(caller),
      at: now,
      receipt: retirement.receiptId,
      changes: retired.map((path) => ({ path, before: valueAt(stored.doc, path) })),
    },
    workAuthor(caller)?.key ?? null,
    routes,
  );
  return { revision: next.revision, retired, fulfilled };
}

/** The current Work of one document, for a checkpoint: bare document and revision per route. */
export function documentWorks(
  db: CoreDb,
  document: DocumentKey,
  routes: Routes,
  parse: (address: string) => WorkKey | null,
): { readonly key: WorkKey; readonly revision: number; readonly doc: unknown }[] {
  return db
    .select({
      scopeKey: subject.scopeKey,
      revision: subject.revision,
      schemaVersion: subject.schemaVersion,
      docJson: subject.docJson,
    })
    .from(subject)
    .where(and(eq(subject.sink, "work"), ne(subject.docJson, VACANT)))
    .orderBy(asc(subject.scopeKey))
    .all()
    .flatMap((row) => {
      const key = parse(row.scopeKey);
      return key?.binding === "document" &&
        key.target === document &&
        row.schemaVersion === routes.schemaVersion(key.route)
        ? [{ key, revision: row.revision, doc: JSON.parse(row.docJson) as unknown }]
        : [];
    });
}

/** A listing reads at most this many Works and this many document bytes in total. */
const LIST_ROWS = 2000;
const LIST_BYTES = 32 * 1024 * 1024;

/** Every stored Work, for the census; stale-stamped rows are listed so the census can say so; vacant keys are not. */
export function listWorks(
  db: CoreDb,
  routes: Routes,
): {
  readonly records: {
    readonly route: string;
    readonly address: string;
    readonly revision: number;
    readonly doc: unknown;
    readonly current: boolean;
  }[];
  readonly truncated: boolean;
} {
  const found = db
    .select({
      kind: subject.kind,
      scopeKey: subject.scopeKey,
      revision: subject.revision,
      schemaVersion: subject.schemaVersion,
      docJson: subject.docJson,
    })
    .from(subject)
    .where(ne(subject.docJson, VACANT))
    .orderBy(subject.id)
    .limit(LIST_ROWS + 1)
    .all();
  let truncated = found.length > LIST_ROWS;
  let bytes = 0;
  const records = [];
  for (const row of found.slice(0, LIST_ROWS)) {
    bytes += row.docJson.length;
    if (bytes > LIST_BYTES) {
      truncated = true;
      break;
    }
    records.push({
      route: row.kind,
      address: row.scopeKey,
      revision: row.revision,
      doc: JSON.parse(row.docJson) as unknown,
      current: row.schemaVersion === routes.schemaVersion(row.kind),
    });
  }
  return { records, truncated };
}

/** Empties every Work of retired routes, unread (their schema is gone); each key stays vacant. */
export function retireRoutes(db: CoreDb, routes: ReadonlyArray<string>, now: number): void {
  if (!routes.length) return;
  const ids = db
    .select({ id: subject.id })
    .from(subject)
    .where(and(inArray(subject.kind, [...routes]), ne(subject.docJson, VACANT)))
    .all()
    .map((row) => row.id);
  if (!ids.length) return;
  db.delete(workEdit).where(inArray(workEdit.subjectId, ids)).returning({ id: workEdit.id }).all();
  db.update(subject)
    .set({ docJson: VACANT, revision: sql`${subject.revision} + 1`, updatedMs: now })
    .where(inArray(subject.id, ids))
    .returning({ id: subject.id })
    .all();
}

export interface WorkMove {
  readonly route: string;
  readonly fromAddress: string;
  readonly toAddress: string;
  /** The source revision the caller compared against; a moved source refuses the whole Save As. */
  readonly expectedRevision: number;
}

/**
 * One Save As: compare every source and vacant destination, then rekey every route's Work and
 * record each lineage event, in the caller's one transaction. A refused compare moves nothing
 * (WorkCommit.tla NoSplit). Revisions stay monotonic per key (P-113): the source is left vacant one
 * past its last revision, and a Work moved onto a vacant key numbers on above that key's floor.
 */
export function moveWorks(
  db: CoreDb,
  input: { readonly lineages: readonly string[]; readonly moves: readonly WorkMove[] },
  now: number,
): boolean {
  if (!input.moves.length || !input.lineages.length) return false;
  const at = (route: string, address: string) =>
    db
      .select({
        id: subject.id,
        revision: subject.revision,
        schemaVersion: subject.schemaVersion,
        sink: subject.sink,
        docJson: subject.docJson,
      })
      .from(subject)
      .where(and(eq(subject.kind, route), eq(subject.scopeKey, address)))
      .get();
  for (const { route, fromAddress, toAddress, expectedRevision } of input.moves) {
    const from = at(route, fromAddress);
    const to = at(route, toAddress);
    if (fromAddress === toAddress || (to && to.docJson !== VACANT)) return false;
    if (!from || from.docJson === VACANT || from.revision !== expectedRevision) return false;
  }
  for (const { route, fromAddress, toAddress } of input.moves) {
    const from = at(route, fromAddress)!;
    const vacant = at(route, toAddress);
    const lift = vacant?.revision ?? 0;
    if (vacant)
      db.delete(subject).where(eq(subject.id, vacant.id)).returning({ id: subject.id }).all();
    db.update(subject)
      .set({ scopeKey: toAddress, revision: from.revision + lift, updatedMs: now })
      .where(eq(subject.id, from.id))
      .returning({ id: subject.id })
      .all();
    if (lift)
      for (const edit of rows(db, from.id))
        db.update(workEdit)
          .set({
            revision: edit.revision + lift,
            base: edit.base + lift,
            recordJson: JSON.stringify(
              edit.record.restores === undefined
                ? edit.record
                : { ...edit.record, restores: edit.record.restores + lift },
            ),
          })
          .where(eq(workEdit.id, edit.id))
          .returning({ id: workEdit.id })
          .all();
    db.insert(subject)
      .values({
        kind: route,
        scopeKey: fromAddress,
        revision: from.revision + 1,
        schemaVersion: from.schemaVersion,
        sink: from.sink,
        docJson: VACANT,
        updatedMs: now,
      })
      .returning({ id: subject.id })
      .all();
  }
  for (const lineageId of input.lineages)
    db.insert(documentLineage)
      .values({ lineageId, landedMs: now })
      .onConflictDoNothing({ target: documentLineage.lineageId })
      .returning({ id: documentLineage.lineageId })
      .all();
  return true;
}

/** Lineage events whose move landed but whose shell install has not settled them. */
export const landedMoves = (db: CoreDb): string[] =>
  db
    .select({ lineageId: documentLineage.lineageId })
    .from(documentLineage)
    .where(isNull(documentLineage.settledMs))
    .orderBy(documentLineage.landedMs)
    .all()
    .map((row) => row.lineageId);

export const settleMove = (db: CoreDb, lineage: string, now: number): void =>
  void db
    .update(documentLineage)
    .set({ settledMs: now })
    .where(and(eq(documentLineage.lineageId, lineage), isNull(documentLineage.settledMs)))
    .returning({ id: documentLineage.lineageId })
    .all();
