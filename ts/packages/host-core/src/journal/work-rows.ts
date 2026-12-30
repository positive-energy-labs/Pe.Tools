import { and, asc, eq, inArray, isNull, lt, desc, ne, sql } from "drizzle-orm";
import {
  shellTimelineActor,
  isRecord,
  type ActionReceipt,
  workEditRecordSchema,
  type Caller,
  type DocumentKey,
  type WorkEdit,
  type WorkEditRecord,
  type WorkKey,
  type WorkPath,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import { documentLineage } from "../../../host-internal/src/sqlite/schema-revit.ts";
import { subject, workEdit } from "../../../host-internal/src/sqlite/schema-work.ts";
import { workAuthor } from "../identity.ts";
import { projectWorks, restored, RETAINED_EDITS } from "./work-timeline.ts";
import type { CoreDb } from "../ports.ts";
import {
  Refused,
  type WorkPut,
  type WorkRestore,
  type WorkRetirement,
  type WorkRoutes,
} from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { canonicalJson, overlaps, sameJson, setAt, valueAt, workAddress } from "./json.ts";

const VACANT = "null";

type Routes = Pick<WorkRoutes["Service"], "check" | "defaults">;
type Change = WorkEditRecord["changes"][number];
type Row = WorkEdit & { readonly id: number };
export interface Stored {
  readonly id: number | null;
  readonly doc: unknown;
  readonly revision: number;
  readonly floor: number;
}

const refuse = (problem: RefusalCode, message: string, status = 409) =>
  new Refused({ next: { kind: "again" }, problem, message, status });

export const authorOf = (caller: Caller): string => {
  const actor = caller.kind === "page" ? caller.initiator : caller;
  return actor.kind === "pea"
    ? `pea:${actor.thread}`
    : actor.kind === "human"
      ? `human:${canonicalJson([actor.via, actor.login ?? null, actor.device ?? null])}`
      : `${actor.kind}:${canonicalJson(actor)}`;
};

function storedAuthor(stamp: string | null, record: WorkEditRecord) {
  return stamp === workAuthor(record.actor)?.key ? stamp : null;
}

const where = (key: WorkKey) =>
  and(eq(subject.kind, key.route), eq(subject.scopeKey, workAddress(key)));

const subjectRow = (db: CoreDb, key: WorkKey) =>
  db
    .select({
      id: subject.id,
      revision: subject.revision,
      docJson: subject.docJson,
    })
    .from(subject)
    .where(where(key))
    .get();

export function readWork(db: CoreDb, key: WorkKey): Stored {
  const row = subjectRow(db, key);
  const floor = row?.revision ?? 0;
  if (!row || row.docJson === VACANT) return { id: null, doc: null, revision: 0, floor };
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

export function workHistory(db: CoreDb, stored: Stored): WorkEdit[] {
  return stored.id === null ? [] : rows(db, stored.id).map(({ id: _, ...edit }) => edit);
}

function commit(
  db: CoreDb,
  key: WorkKey,
  stored: Stored,
  doc: unknown,
  record: WorkEditRecord,
  author: string | null,
): Stored {
  const docJson = JSON.stringify(doc);
  const revision = stored.floor + 1;
  const address = workAddress(key);
  const set = {
    revision,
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

const provenance = (caller: Caller): Pick<WorkEditRecord, "actor" | "surface"> => ({
  actor: shellTimelineActor(caller),
  ...(caller.kind === "page" && { surface: { kind: "page" as const, id: caller.page } }),
});

const fence = (key: WorkKey, stored: Stored, expected: number | undefined) =>
  expected === undefined || expected === stored.revision
    ? null
    : refuse(
        "work.stale",
        `Work moved to revision ${stored.revision} since you read revision ${expected}. Read route:${key.route} again and resend with expectedRevision: ${stored.revision}.`,
      );

function changesBetween(
  before: unknown,
  after: unknown,
  path: WorkPath = [],
  created?: number,
): Change[] {
  const atomic =
    path.at(-1) === "edit" ||
    path.at(-1) === "suggestion" ||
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
  const prepared: { key: WorkKey; stored: Stored; doc: unknown; record: WorkEditRecord | null }[] =
    [];
  for (const { key, update } of puts) {
    const stored = readWork(db, key);
    const stale = fence(key, stored, update.expectedRevision);
    if (stale) return stale;
    const prior = stored.id === null ? routes.defaults(key.route) : stored.doc;
    const doc =
      update.patches !== undefined
        ? update.patches.reduce<unknown>((at, patch) => setAt(at, patch.path, patch.value), prior)
        : update.doc;
    if (doc === undefined || doc === null)
      return refuse("work.invalid", "A Work document must be a JSON value other than null", 422);
    const invalid = routes.check(key.route, doc, stored.id === null ? undefined : stored.doc);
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
            ...provenance(caller),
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
    record ? commit(db, key, stored, doc, record, author.key) : stored,
  );
}

const rewrite = (db: CoreDb, edit: Row, record: WorkEditRecord) =>
  db
    .update(workEdit)
    .set({ recordJson: JSON.stringify(record) })
    .where(eq(workEdit.id, edit.id))
    .returning({ id: workEdit.id })
    .all();

export function restoreWorks(
  db: CoreDb,
  restores: ReadonlyArray<WorkRestore>,
  caller: Caller,
  routes: Routes,
  now: number,
  receipts: readonly ActionReceipt[],
): Stored[] | Refused {
  const author = workAuthor(caller);
  if (!author) return refuse("work.author", "Work needs an identified writer", 403);
  if (new Set(restores.map(({ key }) => workAddress(key))).size !== restores.length)
    return refuse("work.invalid", "One restore names each Work once", 422);
  const prepared: { key: WorkKey; stored: Stored; steps: { step: Row; doc: unknown }[] }[] = [];
  for (const { key, expectedRevision, revisions, inverse } of restores) {
    const stored = readWork(db, key);
    if (stored.id === null) return refuse("work.none", "There is no Work to undo", 404);
    const stale = fence(key, stored, expectedRevision);
    if (stale) return stale;
    const history = rows(db, stored.id);
    const part = projectWorks([{ key, ...stored, edits: history }], receipts, author.key);
    const wanted = revisions ?? part.undo?.plan?.[0]?.revisions.slice(0, 1) ?? [];
    const own = wanted.flatMap(
      (revision) => history.find((e) => e.revision === revision && e.author === author.key) ?? [],
    );
    const consumed = own.find((step) => step.record.consumedBy);
    if (consumed)
      return refuse(
        "work.undo-consumed",
        `Revit already applied this step, so it cannot be undone. Read op:action.read, input { id: "${consumed.record.consumedBy}" }, for what it wrote, then stage the earlier value on route:${key.route} as a new edit.`,
      );
    const candidate = [part.undo, part.redo].find(
      (c) => wanted.length && wanted.every((r, i) => c?.plan?.[0]?.revisions[i] === r),
    );
    if (own.length !== wanted.length || !candidate)
      return refuse(
        "work.undo-none",
        `This is not your own next step to undo or redo. Read route:${key.route} again, then call route:${key.route}.history with its revision as expectedRevision.`,
      );
    if (candidate.refusal) return refuse("work.undo-moved", candidate.refusal);
    if (
      inverse &&
      !sameJson(
        inverse,
        own[0]!.record.changes.map(({ path, before }) => ({ path, value: before })),
      )
    )
      return refuse("work.undo-moved", "This inverse does not match the recorded change");
    const steps = [];
    for (const step of own) {
      const from = steps.at(-1)?.doc ?? stored.doc;
      const doc = restored(from, step);
      if (doc == null)
        return refuse(
          "work.undo-moved",
          `Work changed after this step, so it cannot be undone. Read route:${key.route} again and stage the earlier value as a new edit.`,
        );
      const invalid = routes.check(key.route, doc, from);
      if (invalid) return invalid;
      steps.push({ step, doc });
    }
    prepared.push({ key, stored, steps });
  }
  return prepared.map(({ key, stored, steps }) =>
    steps.reduce((at, { step, doc }) => {
      rewrite(db, step, { ...step.record, undone: true });
      return commit(
        db,
        key,
        at,
        doc,
        {
          kind: "restore",
          ...provenance(caller),
          at: now,
          restores: step.revision,
          changes: changesBetween(at.doc, doc),
        },
        author.key,
      );
    }, stored),
  );
}

export function retireWork(
  db: CoreDb,
  key: WorkKey,
  retirement: WorkRetirement,
  caller: Caller,
  now: number,
) {
  const stored = readWork(db, key);
  const fulfilled = retirement.paths.map((path) => [...path]);
  if (stored.id === null) return { revision: 0, retired: [], changed: fulfilled };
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
    return sha256Hex(canonicalJson(cur)) === retirement.valueHashes[i];
  });
  const changed = fulfilled.filter((path) => !retired.includes(path));
  for (const edit of history)
    if (
      edit.revision <= retirement.consumedAt &&
      edit.record.changes.some((c) => retired.some((path) => overlaps(c.path, path)))
    )
      rewrite(db, edit, { ...edit.record, consumedBy: retirement.receiptId });
  if (!retired.length) return { revision: stored.revision, retired, changed };
  const doc = retired.reduce<unknown>((at, path) => setAt(at, path, undefined), stored.doc);
  const next = commit(
    db,
    key,
    stored,
    doc,
    {
      kind: "retire",
      ...provenance(caller),
      at: now,
      receipt: retirement.receiptId,
      changes: retired.map((path) => ({ path, before: valueAt(stored.doc, path) })),
    },
    workAuthor(caller)?.key ?? null,
  );
  return { revision: next.revision, retired, changed };
}

export function documentWorks(
  db: CoreDb,
  document: DocumentKey,
  parse: (address: string) => WorkKey | null,
): { readonly key: WorkKey; readonly revision: number; readonly doc: unknown }[] {
  return db
    .select({
      scopeKey: subject.scopeKey,
      revision: subject.revision,
      docJson: subject.docJson,
    })
    .from(subject)
    .where(and(eq(subject.sink, "work"), ne(subject.docJson, VACANT)))
    .orderBy(asc(subject.scopeKey))
    .all()
    .flatMap((row) => {
      const key = parse(row.scopeKey);
      return key?.binding === "document" && key.target === document
        ? [{ key, revision: row.revision, doc: JSON.parse(row.docJson) as unknown }]
        : [];
    });
}

const LIST_ROWS = 2000;
const LIST_BYTES = 32 * 1024 * 1024;

export function listWorks(db: CoreDb): {
  readonly records: {
    readonly route: string;
    readonly address: string;
    readonly revision: number;
    readonly doc: unknown;
  }[];
  readonly truncated: boolean;
} {
  const found = db
    .select({
      kind: subject.kind,
      scopeKey: subject.scopeKey,
      revision: subject.revision,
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
    });
  }
  return { records, truncated };
}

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
  readonly expectedRevision: number;
}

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
