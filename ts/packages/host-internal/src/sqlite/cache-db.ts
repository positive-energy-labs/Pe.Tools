import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { Context, Effect, Layer, type Scope } from "effect";
import {
  createCasStore,
  isSha256Hex,
  sha256Hex,
  type CasObjectKind,
  type CasStore,
} from "../cas/index.ts";
import { CACHE_DB_EXPECTED_TRIGGERS, CACHE_DB_MIGRATIONS } from "./cache-db.migrations.ts";
import { PeSqliteError } from "./error.ts";
import { applyEmbeddedMigrations } from "./migrate.ts";
import { openSqliteDatabase, type OpenedSqliteDatabase } from "./open.ts";
import { makeSqliteHandle, type SqliteHandle } from "./service.ts";

export interface Box3D {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

export interface ElementDigestRow {
  readonly elementId: number;
  readonly uniqueId: string;
  readonly versionGuid: string;
  readonly categoryId: number | null;
  readonly box: Box3D | null;
}

export interface ElementVersionDigestInput {
  readonly documentKey: string;
  readonly title: string;
  readonly path?: string | null;
  readonly documentVersionGuid: string;
  readonly numberOfSaves: number;
  readonly hasUnsavedChanges: boolean;
  readonly rows: readonly ElementDigestRow[];
  readonly schemaVersion?: number;
  readonly source?: string | null;
}

export interface IngestDigestResult {
  readonly lineId: string;
  readonly versionId: number;
  readonly digestSha: string;
  readonly deduplicated: boolean;
  readonly rowCount: number;
  readonly openedSpans: number;
  readonly closedSpans: number;
}

export interface ModelVersionDiff {
  readonly lineId: string;
  readonly beforeVersionId: number;
  readonly afterVersionId: number;
  readonly created: readonly ElementDigestRow[];
  readonly deleted: readonly ElementDigestRow[];
  readonly changed: readonly {
    readonly before: ElementDigestRow;
    readonly after: ElementDigestRow;
    readonly boxChanged: boolean;
  }[];
  readonly unchangedCount: number;
  readonly boxToleranceFeet: number;
}

export interface SpatialRowInput {
  readonly snapshotId: string;
  readonly instanceUid?: string;
  readonly uniqueId: string;
  readonly elementId: number;
  readonly categoryId?: number | null;
  readonly name?: string;
  readonly box: Box3D;
}

export interface SpatialRowRecord {
  readonly id: number;
  readonly snapshotId: string;
  readonly instanceUid: string;
  readonly uniqueId: string;
  readonly elementId: number;
  readonly categoryId: number | null;
  readonly name: string;
  readonly box: Box3D;
}

export interface ElementFtsInput {
  readonly uniqueId: string;
  readonly snapshotId: string;
  readonly title: string;
  readonly category?: string;
  readonly detail?: string;
}

export interface ElementFtsHit {
  readonly uniqueId: string;
  readonly snapshotId: string;
  readonly title: string;
  readonly category: string;
  readonly detail: string;
  readonly rank: number;
}

export const DEFAULT_BOX_TOLERANCE_FEET = 0.01;

export const normalizeBox = (box: Box3D): Box3D => ({
  minX: Math.min(box.minX, box.maxX),
  minY: Math.min(box.minY, box.maxY),
  minZ: Math.min(box.minZ, box.maxZ),
  maxX: Math.max(box.minX, box.maxX),
  maxY: Math.max(box.minY, box.maxY),
  maxZ: Math.max(box.minZ, box.maxZ),
});

export const boxesIntersect = (a: Box3D, b: Box3D): boolean => {
  const na = normalizeBox(a);
  const nb = normalizeBox(b);
  return (
    na.minX <= nb.maxX &&
    na.maxX >= nb.minX &&
    na.minY <= nb.maxY &&
    na.maxY >= nb.minY &&
    na.minZ <= nb.maxZ &&
    na.maxZ >= nb.minZ
  );
};

const isFiniteBox = (box: Box3D | null | undefined): box is Box3D =>
  box != null &&
  Number.isFinite(box.minX) &&
  Number.isFinite(box.minY) &&
  Number.isFinite(box.minZ) &&
  Number.isFinite(box.maxX) &&
  Number.isFinite(box.maxY) &&
  Number.isFinite(box.maxZ);

const boxesEqualExact = (a: Box3D | null, b: Box3D | null): boolean => {
  if (a === null || b === null) return a === b;
  return (
    a.minX === b.minX &&
    a.minY === b.minY &&
    a.minZ === b.minZ &&
    a.maxX === b.maxX &&
    a.maxY === b.maxY &&
    a.maxZ === b.maxZ
  );
};

const boxChangedBeyond = (a: Box3D | null, b: Box3D | null, tolerance: number): boolean => {
  if (a === null || b === null) return a !== b;
  return (
    Math.abs(a.minX - b.minX) > tolerance ||
    Math.abs(a.minY - b.minY) > tolerance ||
    Math.abs(a.minZ - b.minZ) > tolerance ||
    Math.abs(a.maxX - b.maxX) > tolerance ||
    Math.abs(a.maxY - b.maxY) > tolerance ||
    Math.abs(a.maxZ - b.maxZ) > tolerance
  );
};

const toBox = (row: {
  readonly min_x: unknown;
  readonly min_y: unknown;
  readonly min_z: unknown;
  readonly max_x: unknown;
  readonly max_y: unknown;
  readonly max_z: unknown;
}): Box3D | null => {
  if (
    typeof row.min_x !== "number" ||
    typeof row.min_y !== "number" ||
    typeof row.min_z !== "number" ||
    typeof row.max_x !== "number" ||
    typeof row.max_y !== "number" ||
    typeof row.max_z !== "number"
  ) {
    return null;
  }
  return {
    minX: row.min_x,
    minY: row.min_y,
    minZ: row.min_z,
    maxX: row.max_x,
    maxY: row.max_y,
    maxZ: row.max_z,
  };
};

const toDigestRow = (row: Record<string, unknown>): ElementDigestRow => ({
  elementId: Number(row.element_id),
  uniqueId: String(row.unique_id),
  versionGuid: String(row.version_guid),
  categoryId:
    row.category_id === null || row.category_id === undefined ? null : Number(row.category_id),
  box: toBox(row as Parameters<typeof toBox>[0]),
});

/** Record or touch a blob's metadata in `cache.db.blob`. */
export function recordBlobRow(
  raw: DatabaseSync,
  sha256: string,
  kind: CasObjectKind,
  sizeBytes: number,
  nowMs = Date.now(),
): void {
  raw
    .prepare(
      `INSERT INTO blob (sha256, kind, size_bytes, created_ms, last_seen_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(sha256) DO UPDATE SET last_seen_ms = excluded.last_seen_ms`,
    )
    .run(sha256, kind, sizeBytes, nowMs, nowMs);
}

/**
 * Upsert spatial rows into `spatial_row` and synchronize `spatial_rtree`.
 * Runs inside the caller's transaction (or standalone).
 */
export function upsertSpatialRowsSync(raw: DatabaseSync, rows: readonly SpatialRowInput[]): number {
  const selectExisting = raw.prepare(
    `SELECT id FROM spatial_row WHERE snapshot_id = ? AND instance_uid = ? AND unique_id = ?`,
  );
  const deleteRow = raw.prepare(`DELETE FROM spatial_row WHERE id = ?`);
  const insertRow = raw.prepare(
    `INSERT INTO spatial_row (snapshot_id, instance_uid, unique_id, element_id, category_id, name, min_x, max_x, min_y, max_y, min_z, max_z)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertRtree = raw.prepare(
    `INSERT INTO spatial_rtree (id, min_x, max_x, min_y, max_y, min_z, max_z)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  let written = 0;
  for (const row of rows) {
    if (!isFiniteBox(row.box)) continue;
    const box = normalizeBox(row.box);
    const instanceUid = row.instanceUid ?? "";
    const existing = selectExisting.get(row.snapshotId, instanceUid, row.uniqueId) as
      | { readonly id: number }
      | undefined;
    if (existing) deleteRow.run(existing.id);
    const inserted = insertRow.run(
      row.snapshotId,
      instanceUid,
      row.uniqueId,
      row.elementId,
      row.categoryId ?? null,
      row.name ?? "",
      box.minX,
      box.maxX,
      box.minY,
      box.maxY,
      box.minZ,
      box.maxZ,
    );
    const rowId = Number(inserted.lastInsertRowid);
    insertRtree.run(rowId, box.minX, box.maxX, box.minY, box.maxY, box.minZ, box.maxZ);
    written++;
  }
  return written;
}

/** Delete a spatial row by `(snapshotId, instanceUid, uniqueId)` — trigger cleans `spatial_rtree`. */
export function deleteSpatialRowSync(
  raw: DatabaseSync,
  snapshotId: string,
  uniqueId: string,
  instanceUid = "",
): void {
  raw
    .prepare(`DELETE FROM spatial_row WHERE snapshot_id = ? AND instance_uid = ? AND unique_id = ?`)
    .run(snapshotId, instanceUid, uniqueId);
}

/**
 * 3D R-Tree bounding-box query joined to `spatial_row` with exact double-precision overlap filter.
 * Runs cleanly with Revit closed.
 */
export function querySpatialBboxSync(
  raw: DatabaseSync,
  snapshotId: string,
  box: Box3D,
  options?: { readonly instanceUid?: string; readonly categoryId?: number },
): SpatialRowRecord[] {
  const q = normalizeBox(box);
  const rows = raw
    .prepare(
      `SELECT r.id, r.snapshot_id, r.instance_uid, r.unique_id, r.element_id, r.category_id, r.name,
              r.min_x, r.max_x, r.min_y, r.max_y, r.min_z, r.max_z
       FROM spatial_rtree t
       JOIN spatial_row r ON r.id = t.id
       WHERE t.min_x <= ? AND t.max_x >= ?
         AND t.min_y <= ? AND t.max_y >= ?
         AND t.min_z <= ? AND t.max_z >= ?
         AND r.snapshot_id = ?
       ORDER BY r.element_id, r.unique_id`,
    )
    .all(q.maxX, q.minX, q.maxY, q.minY, q.maxZ, q.minZ, snapshotId) as Record<string, unknown>[];

  const results: SpatialRowRecord[] = [];
  for (const r of rows) {
    if (options?.instanceUid !== undefined && String(r.instance_uid) !== options.instanceUid) {
      continue;
    }
    const categoryId =
      r.category_id === null || r.category_id === undefined ? null : Number(r.category_id);
    if (options?.categoryId !== undefined && categoryId !== options.categoryId) continue;
    const rowBox: Box3D = {
      minX: Number(r.min_x),
      maxX: Number(r.max_x),
      minY: Number(r.min_y),
      maxY: Number(r.max_y),
      minZ: Number(r.min_z),
      maxZ: Number(r.max_z),
    };
    // R-Tree stores 32-bit floats internally (conservative bounds); verify exact double overlap.
    if (!boxesIntersect(rowBox, q)) continue;
    results.push({
      id: Number(r.id),
      snapshotId: String(r.snapshot_id),
      instanceUid: String(r.instance_uid),
      uniqueId: String(r.unique_id),
      elementId: Number(r.element_id),
      categoryId,
      name: String(r.name),
      box: rowBox,
    });
  }
  return results;
}

/** Replace FTS5 index entries for a snapshot. */
export function indexElementsFtsSync(
  raw: DatabaseSync,
  snapshotId: string,
  entries: readonly ElementFtsInput[],
): void {
  raw.prepare(`DELETE FROM element_fts WHERE snapshot_id = ?`).run(snapshotId);
  const insert = raw.prepare(
    `INSERT INTO element_fts (unique_id, snapshot_id, title, category, detail) VALUES (?, ?, ?, ?, ?)`,
  );
  for (const entry of entries) {
    insert.run(
      entry.uniqueId,
      entry.snapshotId,
      entry.title,
      entry.category ?? "",
      entry.detail ?? "",
    );
  }
}

/** Full-text search across indexed elements with Revit closed. */
export function searchElementsFtsSync(
  raw: DatabaseSync,
  query: string,
  options?: { readonly snapshotId?: string; readonly limit?: number },
): ElementFtsHit[] {
  const limit = Math.max(1, Math.min(options?.limit ?? 100, 1000));
  const sqlText =
    options?.snapshotId !== undefined
      ? `SELECT unique_id, snapshot_id, title, category, detail, bm25(element_fts) AS rank
         FROM element_fts
         WHERE element_fts MATCH ? AND snapshot_id = ?
         ORDER BY rank LIMIT ?`
      : `SELECT unique_id, snapshot_id, title, category, detail, bm25(element_fts) AS rank
         FROM element_fts
         WHERE element_fts MATCH ?
         ORDER BY rank LIMIT ?`;
  const rows = (
    options?.snapshotId !== undefined
      ? raw.prepare(sqlText).all(query, options.snapshotId, limit)
      : raw.prepare(sqlText).all(query, limit)
  ) as Record<string, unknown>[];
  return rows.map((r) => ({
    uniqueId: String(r.unique_id),
    snapshotId: String(r.snapshot_id),
    title: String(r.title),
    category: String(r.category),
    detail: String(r.detail),
    rank: Number(r.rank),
  }));
}

/**
 * Ingest a parsed element version digest idempotently into `cache.db` + CAS.
 * Updates `model_line`, `model_version`, boundary-indexed `element_span`,
 * latest `spatial_row` + `spatial_rtree` (`snapshot_id = "line:" + lineId`), and `blob`.
 */
export function ingestDigestSync(
  raw: DatabaseSync,
  cas: CasStore,
  digest: ElementVersionDigestInput,
  rawBlobBytes?: Uint8Array,
  nowMs = Date.now(),
): IngestDigestResult {
  const lineId = digest.source && digest.source.length > 0 ? digest.source : digest.documentKey;
  const blobResult = rawBlobBytes ? cas.putBytes(rawBlobBytes) : cas.putJson(digest);
  const digestSha = blobResult.sha256;

  const existing = raw
    .prepare(`SELECT id, row_count FROM model_version WHERE line_id = ? AND digest_sha = ?`)
    .get(lineId, digestSha) as { readonly id: number; readonly row_count: number } | undefined;
  if (existing) {
    recordBlobRow(raw, digestSha, "element-digest", blobResult.sizeBytes, nowMs);
    return {
      lineId,
      versionId: existing.id,
      digestSha,
      deduplicated: true,
      rowCount: existing.row_count,
      openedSpans: 0,
      closedSpans: 0,
    };
  }

  recordBlobRow(raw, digestSha, "element-digest", blobResult.sizeBytes, nowMs);

  raw
    .prepare(
      `INSERT INTO model_line (id, document_key, title, path, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         document_key = excluded.document_key,
         title = excluded.title,
         path = excluded.path,
         updated_ms = excluded.updated_ms`,
    )
    .run(lineId, digest.documentKey, digest.title, digest.path ?? null, nowMs, nowMs);

  const insertedVersion = raw
    .prepare(
      `INSERT INTO model_version
        (line_id, doc_version_guid, number_of_saves, has_unsaved_changes, digest_sha, row_count, ingested_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      lineId,
      digest.documentVersionGuid,
      digest.numberOfSaves,
      digest.hasUnsavedChanges ? 1 : 0,
      digestSha,
      digest.rows.length,
      nowMs,
    );
  const versionId = Number(insertedVersion.lastInsertRowid);

  // Load currently live spans for this model line and compute exact minimal delta.
  const liveRows = raw
    .prepare(
      `SELECT id, unique_id, element_id, version_guid, category_id, min_x, min_y, min_z, max_x, max_y, max_z
       FROM element_span
       WHERE line_id = ? AND close_version_id IS NULL`,
    )
    .all(lineId) as Record<string, unknown>[];

  const liveByUid = new Map<string, { readonly spanId: number; readonly row: ElementDigestRow }>();
  for (const r of liveRows) {
    liveByUid.set(String(r.unique_id), { spanId: Number(r.id), row: toDigestRow(r) });
  }

  const closeSpan = raw.prepare(`UPDATE element_span SET close_version_id = ? WHERE id = ?`);
  const openSpan = raw.prepare(
    `INSERT INTO element_span
      (line_id, unique_id, element_id, version_guid, category_id, min_x, min_y, min_z, max_x, max_y, max_z, open_version_id, close_version_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  );

  const snapshotId = `line:${lineId}`;
  const spatialUpserts: SpatialRowInput[] = [];
  const spatialDeletes: string[] = [];
  let openedSpans = 0;
  let closedSpans = 0;

  for (const next of digest.rows) {
    const prev = liveByUid.get(next.uniqueId);
    const normalizedBox = isFiniteBox(next.box) ? normalizeBox(next.box) : null;
    if (prev) {
      liveByUid.delete(next.uniqueId);
      const unchanged =
        prev.row.elementId === next.elementId &&
        prev.row.versionGuid === next.versionGuid &&
        prev.row.categoryId === (next.categoryId ?? null) &&
        boxesEqualExact(prev.row.box, normalizedBox);
      if (unchanged) continue;
      closeSpan.run(versionId, prev.spanId);
      closedSpans++;
    }
    openSpan.run(
      lineId,
      next.uniqueId,
      next.elementId,
      next.versionGuid,
      next.categoryId ?? null,
      normalizedBox?.minX ?? null,
      normalizedBox?.minY ?? null,
      normalizedBox?.minZ ?? null,
      normalizedBox?.maxX ?? null,
      normalizedBox?.maxY ?? null,
      normalizedBox?.maxZ ?? null,
      versionId,
    );
    openedSpans++;
    if (normalizedBox) {
      spatialUpserts.push({
        snapshotId,
        instanceUid: "",
        uniqueId: next.uniqueId,
        elementId: next.elementId,
        categoryId: next.categoryId ?? null,
        box: normalizedBox,
      });
    } else if (prev?.row.box) {
      spatialDeletes.push(next.uniqueId);
    }
  }

  for (const [uid, gone] of liveByUid) {
    closeSpan.run(versionId, gone.spanId);
    closedSpans++;
    if (gone.row.box) spatialDeletes.push(uid);
  }

  for (const uid of spatialDeletes) deleteSpatialRowSync(raw, snapshotId, uid, "");
  if (spatialUpserts.length > 0) upsertSpatialRowsSync(raw, spatialUpserts);

  return {
    lineId,
    versionId,
    digestSha,
    deduplicated: false,
    rowCount: digest.rows.length,
    openedSpans,
    closedSpans,
  };
}

/**
 * Parse and ingest one immutable C# spool file (`<sha256>.json.gz` or arbitrary `.json.gz`).
 * Verifies SHA-256 against the filename when the filename is a 64-char hex digest.
 */
export function ingestDigestSpoolFileSync(
  raw: DatabaseSync,
  cas: CasStore,
  filePath: string,
  nowMs = Date.now(),
): IngestDigestResult {
  const fileBytes = readFileSync(filePath);
  const actualSha = sha256Hex(fileBytes);
  const name = basename(filePath);
  if (name.endsWith(".json.gz")) {
    const stem = name.slice(0, -".json.gz".length).toLowerCase();
    if (isSha256Hex(stem) && stem !== actualSha) {
      throw new PeSqliteError({
        operation: "cache.ingestSpoolFile",
        code: "SPOOL_HASH_MISMATCH",
        constraint: null,
        message: `Spool file ${name} hash mismatch (expected ${stem}, actual ${actualSha}).`,
      });
    }
  }
  const jsonText = name.endsWith(".gz")
    ? gunzipSync(fileBytes).toString("utf8")
    : fileBytes.toString("utf8");
  const parsed = JSON.parse(jsonText) as ElementVersionDigestInput;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.rows)) {
    throw new PeSqliteError({
      operation: "cache.ingestSpoolFile",
      code: "SPOOL_INVALID_DIGEST",
      constraint: null,
      message: `Spool file ${name} is not a valid ElementVersionDigest.`,
    });
  }
  return ingestDigestSync(raw, cas, parsed, fileBytes, nowMs);
}

/**
 * Scan a C# `SyncDigestStore` spool directory tree and ingest all immutable `*.json.gz` files
 * ordered by `numberOfSaves` so temporal spans form the exact chronological model history.
 */
export function ingestDigestSpoolDirSync(
  raw: DatabaseSync,
  cas: CasStore,
  spoolRoot: string,
  nowMs = Date.now(),
): IngestDigestResult[] {
  if (!existsSync(spoolRoot)) return [];
  const candidates: {
    readonly path: string;
    readonly bytes: Buffer;
    readonly digest: ElementVersionDigestInput;
  }[] = [];

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".json.gz")) {
        const bytes = readFileSync(full);
        const actualSha = sha256Hex(bytes);
        const stem = entry.name.slice(0, -".json.gz".length).toLowerCase();
        if (isSha256Hex(stem) && stem !== actualSha) {
          throw new PeSqliteError({
            operation: "cache.ingestSpoolDir",
            code: "SPOOL_HASH_MISMATCH",
            constraint: null,
            message: `Spool file ${entry.name} hash mismatch (expected ${stem}, actual ${actualSha}).`,
          });
        }
        const digest = JSON.parse(gunzipSync(bytes).toString("utf8")) as ElementVersionDigestInput;
        if (digest && typeof digest === "object" && Array.isArray(digest.rows)) {
          candidates.push({ path: full, bytes, digest });
        }
      }
    }
  };
  walk(spoolRoot);

  candidates.sort(
    (a, b) =>
      a.digest.numberOfSaves - b.digest.numberOfSaves ||
      a.digest.documentVersionGuid.localeCompare(b.digest.documentVersionGuid) ||
      a.path.localeCompare(b.path),
  );

  const results: IngestDigestResult[] = [];
  for (const candidate of candidates) {
    results.push(ingestDigestSync(raw, cas, candidate.digest, candidate.bytes, nowMs));
  }
  return results;
}

/**
 * O(delta) boundary-indexed element diff between two ingested `model_version`s on one `model_line`.
 * Touches only spans opened or closed in `(beforeVersionId, afterVersionId]` — zero Revit dependency.
 */
export function diffModelVersionsSync(
  raw: DatabaseSync,
  lineId: string,
  beforeVersionId: number,
  afterVersionId: number,
  boxToleranceFeet = DEFAULT_BOX_TOLERANCE_FEET,
): ModelVersionDiff {
  if (boxToleranceFeet < 0) {
    throw new PeSqliteError({
      operation: "cache.diffModelVersions",
      code: "INVALID_TOLERANCE",
      constraint: null,
      message: "boxToleranceFeet must be non-negative.",
    });
  }
  const beforeMeta = raw
    .prepare(`SELECT id, row_count FROM model_version WHERE id = ? AND line_id = ?`)
    .get(beforeVersionId, lineId) as
    | { readonly id: number; readonly row_count: number }
    | undefined;
  const afterMeta = raw
    .prepare(`SELECT id, row_count FROM model_version WHERE id = ? AND line_id = ?`)
    .get(afterVersionId, lineId) as { readonly id: number; readonly row_count: number } | undefined;
  if (!beforeMeta || !afterMeta) {
    throw new PeSqliteError({
      operation: "cache.diffModelVersions",
      code: "VERSION_NOT_FOUND",
      constraint: null,
      message: `Model version ${!beforeMeta ? beforeVersionId : afterVersionId} not found on line ${lineId}.`,
    });
  }
  if (beforeVersionId === afterVersionId) {
    return {
      lineId,
      beforeVersionId,
      afterVersionId,
      created: [],
      deleted: [],
      changed: [],
      unchangedCount: beforeMeta.row_count,
      boxToleranceFeet,
    };
  }
  const reversed = beforeVersionId > afterVersionId;
  const lo = reversed ? afterVersionId : beforeVersionId;
  const hi = reversed ? beforeVersionId : afterVersionId;

  const openedRows = raw
    .prepare(
      `SELECT unique_id, element_id, version_guid, category_id, min_x, min_y, min_z, max_x, max_y, max_z
       FROM element_span
       WHERE line_id = ?
         AND open_version_id > ? AND open_version_id <= ?
         AND (close_version_id IS NULL OR close_version_id > ?)`,
    )
    .all(lineId, lo, hi, hi) as Record<string, unknown>[];

  const closedRows = raw
    .prepare(
      `SELECT unique_id, element_id, version_guid, category_id, min_x, min_y, min_z, max_x, max_y, max_z
       FROM element_span
       WHERE line_id = ?
         AND close_version_id > ? AND close_version_id <= ?
         AND open_version_id <= ?`,
    )
    .all(lineId, lo, hi, lo) as Record<string, unknown>[];

  const beforeMap = new Map<string, ElementDigestRow>();
  for (const r of reversed ? openedRows : closedRows) {
    const row = toDigestRow(r);
    beforeMap.set(row.uniqueId, row);
  }
  const afterMap = new Map<string, ElementDigestRow>();
  for (const r of reversed ? closedRows : openedRows) {
    const row = toDigestRow(r);
    afterMap.set(row.uniqueId, row);
  }

  const created: ElementDigestRow[] = [];
  const deleted: ElementDigestRow[] = [];
  const changed: {
    readonly before: ElementDigestRow;
    readonly after: ElementDigestRow;
    readonly boxChanged: boolean;
  }[] = [];

  for (const [uid, afterRow] of afterMap) {
    const beforeRow = beforeMap.get(uid);
    if (!beforeRow) {
      created.push(afterRow);
      continue;
    }
    beforeMap.delete(uid);
    if (beforeRow.versionGuid !== afterRow.versionGuid) {
      changed.push({
        before: beforeRow,
        after: afterRow,
        boxChanged: boxChangedBeyond(beforeRow.box, afterRow.box, boxToleranceFeet),
      });
    }
  }
  for (const remaining of beforeMap.values()) {
    deleted.push(remaining);
  }

  const unchangedCount = Math.max(0, beforeMeta.row_count - deleted.length - changed.length);
  return {
    lineId,
    beforeVersionId,
    afterVersionId,
    created,
    deleted,
    changed,
    unchangedCount,
    boxToleranceFeet,
  };
}

export interface CacheDbConfig {
  /** Path to `cache.db` (or `":memory:"`). */
  readonly dbPath: string;
  /** Root directory for immutable CAS blobs (`<casRootDir>/blobs/sha256/<aa>/<sha>`). */
  readonly casRootDir: string;
}

export interface CacheDb {
  readonly sqlite: SqliteHandle;
  readonly cas: CasStore;
  readonly ingestDigest: (
    digest: ElementVersionDigestInput,
    rawBlobBytes?: Uint8Array,
  ) => Effect.Effect<IngestDigestResult, PeSqliteError>;
  readonly ingestSpoolFile: (filePath: string) => Effect.Effect<IngestDigestResult, PeSqliteError>;
  readonly ingestSpoolDir: (
    spoolRoot: string,
  ) => Effect.Effect<IngestDigestResult[], PeSqliteError>;
  readonly diffVersions: (
    lineId: string,
    beforeVersionId: number,
    afterVersionId: number,
    boxToleranceFeet?: number,
  ) => Effect.Effect<ModelVersionDiff, PeSqliteError>;
  readonly upsertSpatialRows: (
    rows: readonly SpatialRowInput[],
  ) => Effect.Effect<number, PeSqliteError>;
  readonly querySpatialBbox: (
    snapshotId: string,
    box: Box3D,
    options?: { readonly instanceUid?: string; readonly categoryId?: number },
  ) => Effect.Effect<SpatialRowRecord[], PeSqliteError>;
  readonly indexElementsFts: (
    snapshotId: string,
    entries: readonly ElementFtsInput[],
  ) => Effect.Effect<void, PeSqliteError>;
  readonly searchElementsFts: (
    query: string,
    options?: { readonly snapshotId?: string; readonly limit?: number },
  ) => Effect.Effect<ElementFtsHit[], PeSqliteError>;
}

/**
 * Open a synchronous `cache.db` handle (`synchronous=NORMAL`, `WAL`, `foreign_keys=ON`,
 * `busy_timeout=5000`) with embedded migrations and trigger verification.
 */
export function openCacheDbSync(dbPath: string): OpenedSqliteDatabase {
  const opened = openSqliteDatabase({
    path: dbPath,
    synchronous: "NORMAL",
    foreignKeys: true,
    busyTimeoutMs: 5000,
  });
  try {
    applyEmbeddedMigrations(opened.raw, CACHE_DB_MIGRATIONS, {
      expectedTriggers: CACHE_DB_EXPECTED_TRIGGERS,
    });
  } catch (error) {
    opened.close();
    throw error;
  }
  return opened;
}

/**
 * Acquire a scoped Effect `CacheDb` service (`cache.db` with `synchronous="NORMAL"` + immutable CAS).
 */
export const makeCacheDb = (
  config: CacheDbConfig,
): Effect.Effect<CacheDb, PeSqliteError, Scope.Scope> =>
  Effect.gen(function* () {
    const sqlite = yield* makeSqliteHandle({
      path: config.dbPath,
      synchronous: "NORMAL",
      foreignKeys: true,
      busyTimeoutMs: 5000,
      migrations: CACHE_DB_MIGRATIONS,
      expectedTriggers: CACHE_DB_EXPECTED_TRIGGERS,
    });
    const cas = createCasStore(config.casRootDir);

    return {
      sqlite,
      cas,
      ingestDigest: (digest, rawBlobBytes) =>
        sqlite.write("cache.ingestDigest", (_tx, raw) =>
          ingestDigestSync(raw, cas, digest, rawBlobBytes),
        ),
      ingestSpoolFile: (filePath) =>
        sqlite.write("cache.ingestSpoolFile", (_tx, raw) =>
          ingestDigestSpoolFileSync(raw, cas, filePath),
        ),
      ingestSpoolDir: (spoolRoot) =>
        sqlite.write("cache.ingestSpoolDir", (_tx, raw) =>
          ingestDigestSpoolDirSync(raw, cas, spoolRoot),
        ),
      diffVersions: (lineId, beforeVersionId, afterVersionId, boxToleranceFeet) =>
        sqlite.query("cache.diffVersions", (_db, raw) =>
          diffModelVersionsSync(raw, lineId, beforeVersionId, afterVersionId, boxToleranceFeet),
        ),
      upsertSpatialRows: (rows) =>
        sqlite.write("cache.upsertSpatialRows", (_tx, raw) => upsertSpatialRowsSync(raw, rows)),
      querySpatialBbox: (snapshotId, box, options) =>
        sqlite.query("cache.querySpatialBbox", (_db, raw) =>
          querySpatialBboxSync(raw, snapshotId, box, options),
        ),
      indexElementsFts: (snapshotId, entries) =>
        sqlite.write("cache.indexElementsFts", (_tx, raw) =>
          indexElementsFtsSync(raw, snapshotId, entries),
        ),
      searchElementsFts: (query, options) =>
        sqlite.query("cache.searchElementsFts", (_db, raw) =>
          searchElementsFtsSync(raw, query, options),
        ),
    };
  });

export class CacheDbService extends Context.Service<CacheDbService, CacheDb>()(
  "pe/CacheDbService",
) {
  static readonly layer = (config: CacheDbConfig) =>
    Layer.effect(CacheDbService, makeCacheDb(config));
}
