import type { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { sha256Hex, type CasStore } from "../cas/index.ts";
import {
  boxesIntersect,
  deleteSpatialRowSync,
  normalizeBox,
  querySpatialBboxSync,
  recordBlobRow,
  upsertSpatialRowsSync,
  type Box3D,
  type CacheDb,
} from "../sqlite/cache-db.ts";
import type { PeSqliteError } from "../sqlite/error.ts";

export type PredicateKind = "value" | "members" | "exists" | "epoch";
export type PredicateVerdict = "equal" | "different" | "unknown";
export type JobKind = "read" | "calc" | "write";
export type JobState = "queued" | "running" | "completed" | "superseded" | "failed";

export type JobDepSpec =
  | {
      readonly predicate: "value";
      readonly targetKey: string;
      readonly expectedHash: string;
    }
  | {
      readonly predicate: "members";
      readonly snapshotId: string;
      readonly targetKey: string;
      readonly box: Box3D;
      readonly expectedHash: string;
    }
  | {
      readonly predicate: "exists";
      readonly targetKey: string;
      readonly expectedExists: boolean;
    }
  | {
      readonly predicate: "epoch";
      readonly targetKey: string;
      readonly expectedEpoch: number;
    };

export interface SubmitJobInput {
  readonly id: string;
  readonly kind: JobKind;
  readonly documentKey: string;
  readonly cacheKey: string;
  readonly deterministic?: boolean;
  readonly deps: readonly JobDepSpec[];
}

export type SubmitJobResult<T = unknown> =
  | {
      readonly action: "reused";
      readonly jobId: string;
      readonly reusedFromJobId: string;
      readonly resultBlobSha: string;
      readonly result: T;
    }
  | {
      readonly action: "queued";
      readonly jobId: string;
    };

export interface DocChangeInput {
  readonly changeKind:
    | "added"
    | "modified"
    | "deleted"
    | "transaction"
    | "epoch"
    | "closed"
    | "disconnected";
  readonly uniqueId?: string;
  readonly elementId?: number;
  readonly snapshotId?: string;
  readonly instanceUid?: string;
  readonly categoryId?: number | null;
  readonly name?: string;
  readonly oldBox?: Box3D | null;
  readonly newBox?: Box3D | null;
  readonly paramKey?: string;
  /** `undefined` leaves value state unchanged; `null` marks state unknown (fail-closed). */
  readonly valueHash?: string | null;
  /** Target key for an explicit epoch bump (defaults to `documentKey`). */
  readonly epochTargetKey?: string;
  /** Explicit epoch value, or omit with `changeKind: "epoch"` to increment by 1. */
  readonly epoch?: number;
  /** Mark a `members` snapshot unknown when bounds are unavailable. */
  readonly unknownSpatialBounds?: boolean;
}

export interface EvictionReport {
  readonly supersededJobIds: readonly string[];
  readonly preservedWriteJobIds: readonly string[];
  readonly unaffectedJobIds: readonly string[];
}

export interface JobRecord {
  readonly id: string;
  readonly kind: JobKind;
  readonly documentKey: string;
  readonly cacheKey: string;
  readonly state: JobState;
  readonly deterministic: boolean;
  readonly resultBlobSha: string | null;
  readonly createdMs: number;
  readonly updatedMs: number;
}

const UNKNOWN_SENTINEL = "__unknown__";

/** Deterministic SHA-256 of the sorted `uniqueId` members intersecting `box` via `spatial_rtree`. */
export function computeMembersHashSync(raw: DatabaseSync, snapshotId: string, box: Box3D): string {
  const members = querySpatialBboxSync(raw, snapshotId, box);
  const key = members
    .map((m) => `${m.instanceUid}\0${m.uniqueId}`)
    .sort()
    .join("\n");
  return sha256Hex(key);
}

/** Seed or update a `dep_state` entry directly (e.g., initial baseline before queueing). */
export function setDepStateSync(
  raw: DatabaseSync,
  entry: {
    readonly documentKey: string;
    readonly predicate: PredicateKind;
    readonly targetKey: string;
    readonly currentHash?: string | null;
    readonly existsFlag?: boolean | null;
    readonly epoch?: number;
    readonly nowMs?: number;
  },
): void {
  const nowMs = entry.nowMs ?? Date.now();
  const existsInt =
    entry.existsFlag === undefined || entry.existsFlag === null ? null : entry.existsFlag ? 1 : 0;
  raw
    .prepare(
      `INSERT INTO dep_state (document_key, predicate, target_key, current_hash, exists_flag, epoch, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(document_key, predicate, target_key) DO UPDATE SET
         current_hash = excluded.current_hash,
         exists_flag = excluded.exists_flag,
         epoch = excluded.epoch,
         updated_ms = excluded.updated_ms`,
    )
    .run(
      entry.documentKey,
      entry.predicate,
      entry.targetKey,
      entry.currentHash ?? null,
      existsInt,
      entry.epoch ?? 0,
      nowMs,
    );
}

interface StoredDepRow {
  readonly predicate: PredicateKind;
  readonly target_key: string;
  readonly expected_hash: string | null;
  readonly snapshot_id: string | null;
  readonly min_x: number | null;
  readonly min_y: number | null;
  readonly min_z: number | null;
  readonly max_x: number | null;
  readonly max_y: number | null;
  readonly max_z: number | null;
}

/**
 * Evaluate one stored dependency row against `cache.db` (`dep_state` + `spatial_rtree`).
 * Strictly fail-closed: missing or null state evaluates to `"unknown"`.
 */
export function evaluateStoredDepSync(
  raw: DatabaseSync,
  documentKey: string,
  dep: StoredDepRow,
): PredicateVerdict {
  if (dep.predicate === "value") {
    if (dep.expected_hash === null) return "unknown";
    const row = raw
      .prepare(
        `SELECT current_hash FROM dep_state WHERE document_key = ? AND predicate = 'value' AND target_key = ?`,
      )
      .get(documentKey, dep.target_key) as { readonly current_hash: string | null } | undefined;
    if (!row || row.current_hash === null) return "unknown";
    return row.current_hash === dep.expected_hash ? "equal" : "different";
  }

  if (dep.predicate === "exists") {
    if (dep.expected_hash !== "1" && dep.expected_hash !== "0") return "unknown";
    const row = raw
      .prepare(
        `SELECT exists_flag FROM dep_state WHERE document_key = ? AND predicate = 'exists' AND target_key = ?`,
      )
      .get(documentKey, dep.target_key) as { readonly exists_flag: number | null } | undefined;
    if (!row || row.exists_flag === null) return "unknown";
    const expected = dep.expected_hash === "1" ? 1 : 0;
    return row.exists_flag === expected ? "equal" : "different";
  }

  if (dep.predicate === "epoch") {
    if (dep.expected_hash === null) return "unknown";
    const expectedEpoch = Number(dep.expected_hash);
    if (!Number.isFinite(expectedEpoch)) return "unknown";
    const row = raw
      .prepare(
        `SELECT epoch, current_hash FROM dep_state WHERE document_key = ? AND predicate = 'epoch' AND target_key = ?`,
      )
      .get(documentKey, dep.target_key) as
      | { readonly epoch: number; readonly current_hash: string | null }
      | undefined;
    if (!row || row.current_hash === UNKNOWN_SENTINEL) return "unknown";
    return row.epoch === expectedEpoch ? "equal" : "different";
  }

  // predicate === "members"
  if (
    !dep.snapshot_id ||
    dep.expected_hash === null ||
    dep.min_x === null ||
    dep.min_y === null ||
    dep.min_z === null ||
    dep.max_x === null ||
    dep.max_y === null ||
    dep.max_z === null
  ) {
    return "unknown";
  }
  const snapshotState = raw
    .prepare(
      `SELECT current_hash FROM dep_state WHERE document_key = ? AND predicate = 'members' AND target_key = ?`,
    )
    .get(documentKey, dep.snapshot_id) as { readonly current_hash: string | null } | undefined;
  if (snapshotState && snapshotState.current_hash === UNKNOWN_SENTINEL) {
    return "unknown";
  }
  const actualHash = computeMembersHashSync(raw, dep.snapshot_id, {
    minX: dep.min_x,
    minY: dep.min_y,
    minZ: dep.min_z,
    maxX: dep.max_x,
    maxY: dep.max_y,
    maxZ: dep.max_z,
  });
  return actualHash === dep.expected_hash ? "equal" : "different";
}

/** Evaluate all `job_dep` predicates for a job. Empty deps fail closed as `"unknown"`. */
export function evaluateJobDepsSync(
  raw: DatabaseSync,
  documentKey: string,
  jobId: string,
): PredicateVerdict {
  const deps = raw
    .prepare(
      `SELECT predicate, target_key, expected_hash, snapshot_id, min_x, min_y, min_z, max_x, max_y, max_z
       FROM job_dep WHERE job_id = ?`,
    )
    .all(jobId) as unknown as StoredDepRow[];
  if (deps.length === 0) return "unknown";
  let sawUnknown = false;
  for (const dep of deps) {
    const verdict = evaluateStoredDepSync(raw, documentKey, dep);
    if (verdict === "different") return "different";
    if (verdict === "unknown") sawUnknown = true;
  }
  return sawUnknown ? "unknown" : "equal";
}

const insertJobDepsSync = (raw: DatabaseSync, jobId: string, deps: readonly JobDepSpec[]): void => {
  const stmt = raw.prepare(
    `INSERT INTO job_dep (job_id, predicate, target_key, expected_hash, snapshot_id, min_x, min_y, min_z, max_x, max_y, max_z)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const dep of deps) {
    if (dep.predicate === "value") {
      stmt.run(
        jobId,
        "value",
        dep.targetKey,
        dep.expectedHash,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      );
    } else if (dep.predicate === "exists") {
      stmt.run(
        jobId,
        "exists",
        dep.targetKey,
        dep.expectedExists ? "1" : "0",
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      );
    } else if (dep.predicate === "epoch") {
      stmt.run(
        jobId,
        "epoch",
        dep.targetKey,
        String(dep.expectedEpoch),
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      );
    } else {
      const box = normalizeBox(dep.box);
      stmt.run(
        jobId,
        "members",
        dep.targetKey,
        dep.expectedHash,
        dep.snapshotId,
        box.minX,
        box.minY,
        box.minZ,
        box.maxX,
        box.maxY,
        box.maxZ,
      );
    }
  }
};

/**
 * Submit a job to the smart script queue:
 * - Writes (`kind === "write"`) NEVER coalesce, reuse, or evict.
 * - Deterministic reads (`kind === "read"`) reuse a completed result from CAS when ALL predicates
 *   evaluate to `"equal"`.
 */
export function submitJobSync<T = unknown>(
  raw: DatabaseSync,
  cas: CasStore,
  input: SubmitJobInput,
  nowMs = Date.now(),
): SubmitJobResult<T> {
  const deterministic = input.kind === "write" ? false : input.deterministic !== false;

  if (input.kind === "read" && deterministic) {
    const candidates = raw
      .prepare(
        `SELECT id, result_blob_sha
         FROM job
         WHERE document_key = ? AND cache_key = ? AND kind = 'read' AND state = 'completed'
           AND deterministic = 1 AND result_blob_sha IS NOT NULL
         ORDER BY updated_ms DESC, rowid DESC
         LIMIT 8`,
      )
      .all(input.documentKey, input.cacheKey) as {
      readonly id: string;
      readonly result_blob_sha: string;
    }[];

    for (const candidate of candidates) {
      const verdict = evaluateJobDepsSync(raw, input.documentKey, candidate.id);
      if (verdict !== "equal") continue;
      const result = cas.getJson<T>(candidate.result_blob_sha);
      if (result !== null) {
        return {
          action: "reused",
          jobId: input.id,
          reusedFromJobId: candidate.id,
          resultBlobSha: candidate.result_blob_sha,
          result,
        };
      }
    }
  }

  raw
    .prepare(
      `INSERT INTO job (id, kind, document_key, cache_key, state, deterministic, result_blob_sha, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, 'queued', ?, NULL, ?, ?)`,
    )
    .run(
      input.id,
      input.kind,
      input.documentKey,
      input.cacheKey,
      deterministic ? 1 : 0,
      nowMs,
      nowMs,
    );

  if (input.deps.length > 0) {
    insertJobDepsSync(raw, input.id, input.deps);
  }

  return { action: "queued", jobId: input.id };
}

/** Complete a job, storing its result in CAS and optionally replacing/adding observed deps. */
export function completeJobSync(
  raw: DatabaseSync,
  cas: CasStore,
  jobId: string,
  result: unknown,
  deps?: readonly JobDepSpec[],
  nowMs = Date.now(),
): { readonly resultBlobSha: string } {
  const stored = cas.putJson(result);
  recordBlobRow(raw, stored.sha256, "job-result", stored.sizeBytes, nowMs);
  raw
    .prepare(`UPDATE job SET state = 'completed', result_blob_sha = ?, updated_ms = ? WHERE id = ?`)
    .run(stored.sha256, nowMs, jobId);
  if (deps !== undefined) {
    raw.prepare(`DELETE FROM job_dep WHERE job_id = ?`).run(jobId);
    if (deps.length > 0) insertJobDepsSync(raw, jobId, deps);
  }
  return { resultBlobSha: stored.sha256 };
}

/**
 * Apply document changes to `doc_change`, `dep_state`, and `spatial_row`/`spatial_rtree`,
 * then run 4-predicate smart queue eviction over queued `read`/`calc` jobs:
 * - Evaluates old + new bounds on `members` changes (entering OR leaving query box invalidates).
 * - Fails closed on `"unknown"`.
 * - NEVER evicts or coalesces `kind === "write"` jobs.
 */
export function applyDocChangesSync(
  raw: DatabaseSync,
  documentKey: string,
  changes: readonly DocChangeInput[],
  nowMs = Date.now(),
): EvictionReport {
  const insertChange = raw.prepare(
    `INSERT INTO doc_change (
       document_key, change_kind, unique_id, element_id,
       old_min_x, old_min_y, old_min_z, old_max_x, old_max_y, old_max_z,
       new_min_x, new_min_y, new_min_z, new_max_x, new_max_y, new_max_z,
       param_key, value_hash, epoch, at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // Track spatial bounds touched in this batch (both old AND new boxes) per snapshot.
  const touchedSpatialBoxes = new Map<string, Box3D[]>();
  const unknownSnapshots = new Set<string>();

  for (const change of changes) {
    const oldBox = change.oldBox ? normalizeBox(change.oldBox) : null;
    const newBox = change.newBox ? normalizeBox(change.newBox) : null;

    let effectiveEpoch = change.epoch ?? 0;
    if (
      change.changeKind === "epoch" ||
      change.changeKind === "closed" ||
      change.changeKind === "disconnected" ||
      change.epoch !== undefined ||
      change.epochTargetKey !== undefined
    ) {
      const targetKey = change.epochTargetKey ?? documentKey;
      const existing = raw
        .prepare(
          `SELECT epoch FROM dep_state WHERE document_key = ? AND predicate = 'epoch' AND target_key = ?`,
        )
        .get(documentKey, targetKey) as { readonly epoch: number } | undefined;
      effectiveEpoch = change.epoch ?? (existing ? existing.epoch + 1 : 1);
      setDepStateSync(raw, {
        documentKey,
        predicate: "epoch",
        targetKey,
        currentHash: String(effectiveEpoch),
        epoch: effectiveEpoch,
        nowMs,
      });
    }

    insertChange.run(
      documentKey,
      change.changeKind,
      change.uniqueId ?? null,
      change.elementId ?? null,
      oldBox?.minX ?? null,
      oldBox?.minY ?? null,
      oldBox?.minZ ?? null,
      oldBox?.maxX ?? null,
      oldBox?.maxY ?? null,
      oldBox?.maxZ ?? null,
      newBox?.minX ?? null,
      newBox?.minY ?? null,
      newBox?.minZ ?? null,
      newBox?.maxX ?? null,
      newBox?.maxY ?? null,
      newBox?.maxZ ?? null,
      change.paramKey ?? null,
      change.valueHash ?? null,
      effectiveEpoch,
      nowMs,
    );

    if (change.uniqueId && change.paramKey !== undefined && change.valueHash !== undefined) {
      setDepStateSync(raw, {
        documentKey,
        predicate: "value",
        targetKey: `${change.uniqueId}:${change.paramKey}`,
        currentHash: change.valueHash,
        nowMs,
      });
    }

    if (change.uniqueId && (change.changeKind === "added" || change.changeKind === "deleted")) {
      setDepStateSync(raw, {
        documentKey,
        predicate: "exists",
        targetKey: change.uniqueId,
        existsFlag: change.changeKind === "added",
        nowMs,
      });
    }

    const snapshotId = change.snapshotId;
    if (snapshotId) {
      if (change.unknownSpatialBounds) {
        unknownSnapshots.add(snapshotId);
        setDepStateSync(raw, {
          documentKey,
          predicate: "members",
          targetKey: snapshotId,
          currentHash: UNKNOWN_SENTINEL,
          nowMs,
        });
      } else {
        const list = touchedSpatialBoxes.get(snapshotId) ?? [];
        if (oldBox) list.push(oldBox);
        if (newBox) list.push(newBox);
        if (list.length > 0) touchedSpatialBoxes.set(snapshotId, list);

        if (change.uniqueId) {
          if (change.changeKind === "deleted" || newBox === null) {
            if (change.changeKind === "deleted" || change.newBox === null) {
              deleteSpatialRowSync(raw, snapshotId, change.uniqueId, change.instanceUid ?? "");
            }
          } else {
            upsertSpatialRowsSync(raw, [
              {
                snapshotId,
                instanceUid: change.instanceUid ?? "",
                uniqueId: change.uniqueId,
                elementId: change.elementId ?? 0,
                categoryId: change.categoryId ?? null,
                name: change.name ?? "",
                box: newBox,
              },
            ]);
          }
        }
      }
    }
  }

  const queuedJobs = raw
    .prepare(`SELECT id, kind FROM job WHERE document_key = ? AND state = 'queued'`)
    .all(documentKey) as { readonly id: string; readonly kind: JobKind }[];

  const supersede = raw.prepare(`UPDATE job SET state = 'superseded', updated_ms = ? WHERE id = ?`);
  const supersededJobIds: string[] = [];
  const preservedWriteJobIds: string[] = [];
  const unaffectedJobIds: string[] = [];

  for (const q of queuedJobs) {
    if (q.kind === "write") {
      // Contract 2 invariant: writes are NEVER coalesced or evicted.
      preservedWriteJobIds.push(q.id);
      continue;
    }

    const deps = raw
      .prepare(
        `SELECT predicate, target_key, expected_hash, snapshot_id, min_x, min_y, min_z, max_x, max_y, max_z
         FROM job_dep WHERE job_id = ?`,
      )
      .all(q.id) as unknown as StoredDepRow[];

    let verdict: PredicateVerdict = deps.length === 0 ? "unknown" : "equal";

    for (const dep of deps) {
      if (dep.predicate === "members" && dep.snapshot_id) {
        if (unknownSnapshots.has(dep.snapshot_id)) {
          verdict = "unknown";
          break;
        }
        const boxes = touchedSpatialBoxes.get(dep.snapshot_id);
        if (
          boxes &&
          dep.min_x !== null &&
          dep.min_y !== null &&
          dep.min_z !== null &&
          dep.max_x !== null &&
          dep.max_y !== null &&
          dep.max_z !== null
        ) {
          const queryBox: Box3D = {
            minX: dep.min_x,
            minY: dep.min_y,
            minZ: dep.min_z,
            maxX: dep.max_x,
            maxY: dep.max_y,
            maxZ: dep.max_z,
          };
          // Old + new bounds check: moving INTO, OUT OF, or within the query box invalidates.
          if (boxes.some((touched) => boxesIntersect(touched, queryBox))) {
            verdict = "different";
            break;
          }
        }
      }
      const depVerdict = evaluateStoredDepSync(raw, documentKey, dep);
      if (depVerdict === "different") {
        verdict = "different";
        break;
      }
      if (depVerdict === "unknown") {
        verdict = "unknown";
      }
    }

    if (verdict === "different" || verdict === "unknown") {
      supersede.run(nowMs, q.id);
      supersededJobIds.push(q.id);
    } else {
      unaffectedJobIds.push(q.id);
    }
  }

  return {
    supersededJobIds,
    preservedWriteJobIds,
    unaffectedJobIds,
  };
}

export function getJobSync(raw: DatabaseSync, jobId: string): JobRecord | null {
  const row = raw
    .prepare(
      `SELECT id, kind, document_key, cache_key, state, deterministic, result_blob_sha, created_ms, updated_ms
       FROM job WHERE id = ?`,
    )
    .get(jobId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    kind: String(row.kind) as JobKind,
    documentKey: String(row.document_key),
    cacheKey: String(row.cache_key),
    state: String(row.state) as JobState,
    deterministic: Number(row.deterministic) !== 0,
    resultBlobSha: row.result_blob_sha === null ? null : String(row.result_blob_sha),
    createdMs: Number(row.created_ms),
    updatedMs: Number(row.updated_ms),
  };
}

export interface SmartScriptQueue {
  readonly computeMembersHash: (
    snapshotId: string,
    box: Box3D,
  ) => Effect.Effect<string, PeSqliteError>;
  readonly setDepState: (entry: {
    readonly documentKey: string;
    readonly predicate: PredicateKind;
    readonly targetKey: string;
    readonly currentHash?: string | null;
    readonly existsFlag?: boolean | null;
    readonly epoch?: number;
  }) => Effect.Effect<void, PeSqliteError>;
  readonly evaluateJobDeps: (
    documentKey: string,
    jobId: string,
  ) => Effect.Effect<PredicateVerdict, PeSqliteError>;
  readonly submitJob: <T = unknown>(
    input: SubmitJobInput,
  ) => Effect.Effect<SubmitJobResult<T>, PeSqliteError>;
  readonly completeJob: (
    jobId: string,
    result: unknown,
    deps?: readonly JobDepSpec[],
  ) => Effect.Effect<{ readonly resultBlobSha: string }, PeSqliteError>;
  readonly applyDocChanges: (
    documentKey: string,
    changes: readonly DocChangeInput[],
  ) => Effect.Effect<EvictionReport, PeSqliteError>;
  readonly getJob: (jobId: string) => Effect.Effect<JobRecord | null, PeSqliteError>;
}

/** Create an Effect-wrapped 4-predicate smart script queue over a `CacheDb`. */
export function makeSmartScriptQueue(cache: CacheDb): SmartScriptQueue {
  return {
    computeMembersHash: (snapshotId, box) =>
      cache.sqlite.query("queue.computeMembersHash", (_db, raw) =>
        computeMembersHashSync(raw, snapshotId, box),
      ),
    setDepState: (entry) =>
      cache.sqlite.write("queue.setDepState", (_tx, raw) => setDepStateSync(raw, entry)),
    evaluateJobDeps: (documentKey, jobId) =>
      cache.sqlite.query("queue.evaluateJobDeps", (_db, raw) =>
        evaluateJobDepsSync(raw, documentKey, jobId),
      ),
    submitJob: <T = unknown>(input: SubmitJobInput) =>
      cache.sqlite.write("queue.submitJob", (_tx, raw) => submitJobSync<T>(raw, cache.cas, input)),
    completeJob: (jobId, result, deps) =>
      cache.sqlite.write("queue.completeJob", (_tx, raw) =>
        completeJobSync(raw, cache.cas, jobId, result, deps),
      ),
    applyDocChanges: (documentKey, changes) =>
      cache.sqlite.write("queue.applyDocChanges", (_tx, raw) =>
        applyDocChangesSync(raw, documentKey, changes),
      ),
    getJob: (jobId) => cache.sqlite.query("queue.getJob", (_db, raw) => getJobSync(raw, jobId)),
  };
}
