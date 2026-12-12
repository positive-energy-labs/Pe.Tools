import { and, desc, eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Clock, Context, Effect, Layer } from "effect";
import { z } from "zod";
import {
  canonicalRouteInput,
  documentKeySchema,
  familiesReadProgressSchema,
  familyCaptureSchema,
  scheduleReadingSchema,
  summarizeFamiliesObservation,
  workKey,
  workKeySchema,
  type AppliedFilter,
  type DocumentKey,
  type FamiliesMatrixEnvelope,
  type FamiliesObservation,
  type FamiliesObservationSummary,
  type FamiliesReadProgress,
  type FamilyCapture,
  type HistoryRow,
  type ScheduleReading,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import { Demand, type DemandValue } from "@pe/runtime";
import { createCasStore, type CasStore } from "../cas/index.ts";
import { CaptureKinds } from "../kept-captures.ts";
import { feedDep, type FeedDep } from "@pe/host-contracts/agent/feed";
import { openCacheDbSync, recordBlobRow } from "./cache-db.ts";
import { reading, readingElement } from "./cache-db.schema.ts";
import type { OpenedSqliteDatabase } from "./open.ts";
import type { PeDbConnection } from "./pe-db.ts";
import { yieldEventLoop } from "./yield.ts";

export type { FamiliesObservation } from "@pe/host-contracts/agent";

/** Matrix topics and progress pointers are addressed by document key, so a reopen finds them. */
export const keyOf = (target: DocumentKey) => target;

const issues = z.array(
  z.looseObject({ code: z.string(), severity: z.string(), message: z.string() }),
);
const parameter = z.looseObject({
  definition: z.looseObject({
    identity: z.looseObject({ key: z.string(), kind: z.string(), name: z.string() }),
  }),
  kind: z.string(),
  scope: z.string(),
  storageType: z.string(),
  formulaState: z.string(),
  valuesPerType: z.record(z.string(), z.string().nullable()),
});
const familiesObservationSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  work: workKeySchema.refine((work) => work.route === "families"),
  document: documentKeySchema,
  documentTitle: z.string().min(1).optional(),
  filter: z.object({
    categoryNames: z.array(z.string()),
    familyNames: z.array(z.string()),
    placementScope: z.enum(["AllLoaded", "PlacedOnly", "UnplacedOnly"]),
  }),
  capturedAt: z.iso.datetime(),
  completedAt: z.iso.datetime(),
  progress: familiesReadProgressSchema.optional(),
  readback: z
    .object({
      sourceId: z.string().regex(/^[a-f0-9]{64}$/),
      verifiedFamilies: z.array(z.object({ name: z.string().min(1), at: z.iso.datetime() })),
    })
    .optional(),
  result: z.looseObject({
    families: z.array(
      z.looseObject({
        familyId: z.number(),
        familyUniqueId: z.string(),
        familyName: z.string(),
        typeNames: z.array(z.string()),
        parameters: z.array(parameter),
        issues,
        isPartial: z.boolean(),
        placedInstanceCount: z.number(),
      }),
    ),
    issues,
    page: z
      .object({ totalCount: z.number(), returnedCount: z.number(), isTruncated: z.boolean() })
      .nullish(),
  }),
});

type JsonArtifactReference = {
  path: string;
  url: string;
  sha256: string;
  sizeBytes: number;
  format: "json";
};

type ApsParameterCacheReference =
  | {
      source: "parameters-service-cache";
      status: "ready";
      modifiedAt: string;
      artifact: JsonArtifactReference;
    }
  | {
      source: "parameters-service-cache";
      status: "missing" | "malformed";
      reason: string;
    };

type ProgressManifest = {
  observation: Omit<FamiliesObservation, "result">;
  records: string[];
};

const progressManifestSchema = z.object({
  observation: familiesObservationSchema.omit({ result: true }),
  records: z.array(familiesObservationSchema.shape.id),
});

const artifactOf = (path: string, url: string, bytes: Buffer): JsonArtifactReference => ({
  path: resolve(path),
  url,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  sizeBytes: bytes.length,
  format: "json",
});

const familyObservationId = (id: string) => familiesObservationSchema.shape.id.parse(id);

const missingCapture = (label: string) =>
  Object.assign(Error(`ENOENT: no readable capture '${label}'`), { code: "ENOENT" });

const progressReading = (manifest: ProgressManifest, families: unknown[]) => ({
  ...manifest.observation,
  result: {
    families,
    issues: [],
    page: {
      totalCount: manifest.observation.progress?.total ?? manifest.records.length,
      returnedCount: manifest.records.length,
      isTruncated: false,
    },
  },
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The store's scope closed: this write was refused before it touched `cache.db` or CAS. */
export class CaptureStoreClosed extends Error {
  readonly _tag = "CaptureStoreClosed";
  constructor() {
    super("The capture store closed with its host; nothing was written.");
  }
}

/**
 * Derived reading & observation store backed by `cache.db` (`reading` / `reading_element` / `blob`)
 * and immutable SHA-256 CAS (`blobs/sha256/<aa>/<sha>`). Replaces flat-file `ObservationFiles`.
 */
export class CacheReadings {
  readonly kept: CaptureKinds;
  readonly cas: CasStore;
  readonly db: OpenedSqliteDatabase;
  private readonly reads = new Demand();
  private readonly familiesSaves = new Map<string, Promise<unknown>>();
  private readonly liveReads = new Set<string>();
  private readonly listeners = new Set<(key: string, dep: FeedDep) => void>();
  private closing = false;
  private readonly writes = new Set<Promise<unknown>>();
  // Plain fields, not parameter properties: Node's type stripping runs this file without a build.
  readonly storage: StateDirectory;
  private readonly apsCachePath: string;
  private readonly now: () => string;

  constructor(storage: StateDirectory, apsCachePath: string, now: () => string) {
    this.storage = storage;
    this.apsCachePath = apsCachePath;
    this.now = now;
    this.cas = createCasStore(storage.path);
    this.db = openCacheDbSync(join(storage.path, "cache.db"));
    this.kept = new CaptureKinds(storage, this.db, this.cas, () =>
      this.notify("kept", feedDep.capture("kept")),
    );
  }

  get directory(): StateDirectory["path"] {
    return this.storage.path;
  }

  private admit<T>(write: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new CaptureStoreClosed());
    const running = write();
    this.writes.add(running);
    const forget = () => void this.writes.delete(running);
    running.then(forget, forget);
    return running;
  }

  async close() {
    this.closing = true;
    while (this.writes.size) await Promise.allSettled([...this.writes]);
    this.kept.clear();
    this.familiesSaves.clear();
    this.liveReads.clear();
    this.listeners.clear();
    this.db.close();
  }

  /** A stored reading changed: the key its observers hold, and the canonical dep a read of it holds. */
  private notify(key: string, dep: FeedDep) {
    for (const listener of this.listeners) listener(key, dep);
  }
  private familiesChanged(work: string) {
    this.notify(`families-reading:${work}`, feedDep.capture("families-reading", work));
  }
  private matrixChanged(target: DocumentKey) {
    this.notify(`families-matrix:${keyOf(target)}`, feedDep.capture("families-matrix", target));
  }

  /**
   * Every stored reading that changes, by its key (`family:…`, `families-reading:…`,
   * `families-matrix:…`, `kept`) and the dep (`captures/…`) the change moves.
   */
  watch(listener: (key: string, dep: FeedDep) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private subscribe(key: string, notify: () => void) {
    return this.watch((changed) => {
      if (changed === key) notify();
    });
  }

  private readingBlob(id: string, kind: string): string | null {
    return (
      this.db.db
        .select({ blobSha: reading.blobSha })
        .from(reading)
        .where(and(eq(reading.id, id), eq(reading.kind, kind)))
        .limit(1)
        .get()?.blobSha ?? null
    );
  }

  private getPointer(slot: string, scopeKey: string): string | null {
    return this.readingBlob(`ptr:${slot}:${scopeKey}`, "pointer");
  }

  private setPointer(
    db: PeDbConnection,
    slot: string,
    scopeKey: string,
    targetId: string,
    stamp: string,
  ): void {
    db.insert(reading)
      .values({
        id: `ptr:${slot}:${scopeKey}`,
        kind: "pointer",
        scopeKey,
        blobSha: targetId,
        pointerSlot: slot,
        capturedAt: stamp,
        completedAt: stamp,
      })
      .onConflictDoUpdate({ target: reading.id, set: { blobSha: targetId, completedAt: stamp } })
      .run();
  }

  private deletePointer(slot: string, scopeKey: string): void {
    this.db.db
      .delete(reading)
      .where(eq(reading.id, `ptr:${slot}:${scopeKey}`))
      .run();
  }

  private readCasJson<T>(blobSha: string, schema: z.ZodType<T>, label: string): T {
    let bytes: Buffer | null;
    try {
      bytes = this.cas.getBytes(blobSha);
    } catch {
      throw missingCapture(label);
    }
    if (!bytes) throw missingCapture(label);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw missingCapture(label);
    }
    const parsed = schema.safeParse(parsedJson);
    if (!parsed.success) throw missingCapture(label);
    return parsed.data;
  }

  observeFamily(
    scope: WorkKey,
    listener: (value: DemandValue<FamilyCapture[]>) => void,
    prepare?: () => Promise<unknown>,
  ) {
    const key = `family:${canonicalRouteInput(scope)}`;
    return this.reads.observe(
      key,
      async (signal) => {
        await prepare?.();
        signal.throwIfAborted();
        return this.familyReadings(scope, signal);
      },
      (notify) => this.subscribe(key, notify),
      listener,
    );
  }

  observeFamilies(
    work: WorkKey,
    listener: (value: DemandValue<FamiliesObservation | null>) => void,
  ) {
    const key = `families-reading:${workKey(work)}`;
    return this.reads.observe(
      key,
      () => this.displayedFamilies(work),
      (notify) => this.subscribe(key, notify),
      listener,
    );
  }

  observeFamiliesMatrix(
    target: DocumentKey,
    filter: AppliedFilter,
    listener: (value: DemandValue<FamiliesMatrixEnvelope>) => void,
  ) {
    const key = `families-matrix:${keyOf(target)}`;
    return this.reads.observe(
      `${key}:${canonicalRouteInput(filter)}`,
      async () => {
        const progress = await this.familiesProgress(target, filter);
        if (progress) {
          return {
            reading: {
              at: progress.work.binding === "document" ? progress.work.target : null,
              version: null,
              observedAt: progress.capturedAt,
            },
            bodyVersion: progress.id,
          };
        }
        const filterKey = canonicalRouteInput(filter);
        const row = this.db.db
          .select({ id: reading.id })
          .from(reading)
          .where(
            and(
              eq(reading.kind, "families"),
              eq(reading.documentKey, target),
              eq(reading.filterKey, filterKey),
            ),
          )
          .orderBy(desc(reading.completedAt), desc(reading.id))
          .limit(1)
          .get();
        if (!row) return null;
        const latest = await this.families(row.id).catch(() => null);
        return latest
          ? {
              reading: {
                at: latest.work.binding === "document" ? latest.work.target : null,
                version: null,
                observedAt: latest.readback ? latest.completedAt : latest.capturedAt,
              },
              bodyVersion: latest.id,
            }
          : null;
      },
      (notify) => this.subscribe(key, notify),
      listener,
    );
  }

  async saveSchedule(value: Omit<ScheduleReading, "id">): Promise<ScheduleReading> {
    const id = sha256(canonicalRouteInput(value));
    const schedule = scheduleReadingSchema.parse({ ...value, id });
    const bytes = Buffer.from(JSON.stringify(schedule), "utf8");
    const put = this.cas.putBytes(bytes);
    const nowMs = Date.now();
    this.db.db.transaction(
      (tx) => {
        recordBlobRow(this.db.raw, put.sha256, "observation", put.sizeBytes, nowMs);
        tx.insert(reading)
          .values({
            id,
            kind: "schedule",
            scopeKey: schedule.workspaceId,
            documentKey: schedule.document,
            blobSha: put.sha256,
            capturedAt: schedule.capturedAt,
            completedAt: schedule.capturedAt,
            metadataJson: JSON.stringify({
              workspaceId: schedule.workspaceId,
              capturedAt: schedule.capturedAt,
            }),
          })
          .onConflictDoUpdate({
            target: reading.id,
            set: { blobSha: put.sha256, completedAt: schedule.capturedAt },
          })
          .run();
      },
      { behavior: "immediate" },
    );
    await yieldEventLoop();
    return schedule;
  }

  async schedule(id: string): Promise<ScheduleReading> {
    scheduleReadingSchema.shape.id.parse(id);
    const blobSha = this.readingBlob(id, "schedule");
    if (!blobSha) {
      throw Error(
        `Schedule reading ${id.slice(0, 12)} lacks the per-target evidence a push needs; re-read the schedule.`,
      );
    }
    const bytes = this.cas.getBytes(blobSha);
    const parsed = bytes
      ? scheduleReadingSchema.safeParse(JSON.parse(bytes.toString("utf8")))
      : null;
    if (!parsed?.success) {
      throw Error(
        `Schedule reading ${id.slice(0, 12)} lacks the per-target evidence a push needs; re-read the schedule.`,
      );
    }
    return parsed.data;
  }

  async scheduleHistory(workspaceId: string): Promise<HistoryRow[]> {
    const rows = this.db.db
      .select({ id: reading.id, at: reading.capturedAt })
      .from(reading)
      .where(and(eq(reading.kind, "schedule"), eq(reading.scopeKey, workspaceId)))
      .orderBy(desc(reading.capturedAt))
      .all();
    return rows.map((row) => ({ ...row, label: "grid read" }));
  }

  async scheduleWork(workspaceId: string): Promise<ScheduleReading | null> {
    const latest = (await this.scheduleHistory(workspaceId))[0];
    return latest ? this.schedule(latest.id) : null;
  }

  async saveFamily(
    value: Omit<FamilyCapture, "id">,
    current?: () => Promise<void>,
  ): Promise<FamilyCapture> {
    const id = sha256(JSON.stringify(value));
    const capture = familyCaptureSchema.parse({ id, ...value });
    await current?.();
    const put = this.cas.putBytes(Buffer.from(JSON.stringify(capture), "utf8"));
    const scopeKey = canonicalRouteInput(value.key);
    const nowMs = Date.now();
    this.db.db.transaction(
      (tx) => {
        recordBlobRow(this.db.raw, put.sha256, "observation", put.sizeBytes, nowMs);
        tx.insert(reading)
          .values({
            id,
            kind: "family",
            scopeKey,
            blobSha: put.sha256,
            capturedAt: capture.capturedAt,
            completedAt: capture.capturedAt,
          })
          .onConflictDoUpdate({ target: reading.id, set: { blobSha: put.sha256 } })
          .run();
      },
      { behavior: "immediate" },
    );
    await current?.();
    this.notify(`family:${scopeKey}`, feedDep.capture("family", workKey(value.key)));
    return capture;
  }

  async family(id: string, signal?: AbortSignal): Promise<FamilyCapture> {
    familyCaptureSchema.shape.id.parse(id);
    signal?.throwIfAborted();
    const blobSha = this.readingBlob(id, "family");
    if (!blobSha) throw missingCapture(`family/${id}`);
    return this.readCasJson(blobSha, familyCaptureSchema, `family/${id}`);
  }

  async savedFamilyText(id: string): Promise<{ path: string; text: string }> {
    familyCaptureSchema.shape.id.parse(id);
    const blobSha = this.readingBlob(id, "family");
    if (!blobSha) throw missingCapture(`family/${id}`);
    const bytes = this.cas.getBytes(blobSha);
    if (!bytes) throw missingCapture(`family/${id}`);
    return { path: this.cas.pathOf(blobSha), text: bytes.toString("utf8") };
  }

  async familyReadings(scope: WorkKey, signal?: AbortSignal): Promise<FamilyCapture[]> {
    signal?.throwIfAborted();
    const scopeKey = canonicalRouteInput(scope);
    const rows = this.db.db
      .select({ id: reading.id })
      .from(reading)
      .where(and(eq(reading.kind, "family"), eq(reading.scopeKey, scopeKey)))
      .orderBy(desc(reading.capturedAt))
      .all();
    const values: FamilyCapture[] = [];
    for (const row of rows) {
      values.push(await this.family(row.id, signal));
    }
    return values.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  }

  saveFamilies(...args: Parameters<CacheReadings["writeFamilies"]>) {
    return this.admit(() => this.writeFamilies(...args));
  }

  private async writeFamilies(
    value: Omit<FamiliesObservation, "id" | "completedAt" | "result"> & { result: unknown },
    expectedLatestId?: string,
  ): Promise<FamiliesObservation> {
    const work = workKey(value.work);
    if (value.progress) this.liveReads.delete(value.progress.runId);
    const completedAt = this.now();
    const id = sha256(JSON.stringify({ ...value, completedAt }));
    const observation = familiesObservationSchema.parse({
      ...value,
      id,
      completedAt,
    }) as FamiliesObservation;
    const key = sha256(work);

    const save = async () => {
      const put = this.cas.putBytes(Buffer.from(JSON.stringify(observation), "utf8"));
      const nowMs = Date.now();
      const summary = summarizeFamiliesObservation(observation);
      this.db.db.transaction(
        (tx) => {
          if (expectedLatestId && this.getPointer("families-latest", key) !== expectedLatestId)
            throw Error("A newer Families reading replaced the readback basis");
          recordBlobRow(this.db.raw, put.sha256, "observation", put.sizeBytes, nowMs);
          const set = { blobSha: put.sha256, completedAt, metadataJson: JSON.stringify(summary) };
          tx.insert(reading)
            .values({
              id,
              kind: "families",
              scopeKey: work,
              documentKey: observation.document,
              filterKey: canonicalRouteInput(observation.filter),
              capturedAt: observation.capturedAt,
              ...set,
            })
            .onConflictDoUpdate({ target: reading.id, set })
            .run();
          for (const fam of observation.result.families) {
            const values = { readingId: id, uniqueId: fam.familyUniqueId, elementId: fam.familyId };
            tx.insert(readingElement)
              .values(values)
              .onConflictDoUpdate({
                target: [readingElement.readingId, readingElement.uniqueId],
                set: { elementId: values.elementId, paramHash: null },
              })
              .run();
          }
          this.setPointer(tx, "families-latest", key, id, completedAt);
          this.setPointer(tx, "families-display", key, id, completedAt);
        },
        { behavior: "immediate" },
      );
      this.familiesChanged(work);
    };

    const pending = (this.familiesSaves.get(key) ?? Promise.resolve())
      .catch((error) => {
        console.error("captures: asynchronous operation failed", error);
        return undefined;
      })
      .then(save);
    this.familiesSaves.set(key, pending);
    try {
      await pending;
    } finally {
      if (this.familiesSaves.get(key) === pending) this.familiesSaves.delete(key);
    }
    this.matrixChanged(value.document);
    return observation;
  }

  async saveFamiliesReadback(
    sourceId: string,
    document: DocumentKey,
    familyNames: readonly string[],
    at: string,
    result: unknown,
  ): Promise<FamiliesObservation> {
    const source = await this.families(sourceId);
    if (source.document !== document) throw Error("Families readback belongs to another document");
    const verified = familiesObservationSchema.shape.result.parse(result);
    const names = new Set(familyNames);
    if (
      !names.size ||
      verified.page?.isTruncated ||
      verified.issues.some((issue) => issue.severity === "Error") ||
      verified.families.some(
        (family) =>
          !names.has(family.familyName) ||
          family.isPartial ||
          family.issues.some((issue) => issue.severity === "Error") ||
          !source.result.families.some((before) => before.familyName === family.familyName),
      ) ||
      verified.families.length !== names.size ||
      [...names].some((name) => !verified.families.some((family) => family.familyName === name))
    ) {
      throw Error("Targeted Families readback did not return every applied family completely");
    }
    const byName = new Map(verified.families.map((family) => [family.familyName, family]));
    const priorVerified = new Map(
      source.readback?.verifiedFamilies.map((row) => [row.name, row.at]),
    );
    for (const name of names) priorVerified.set(name, at);
    return this.saveFamilies(
      {
        work: source.work,
        document,
        ...(source.documentTitle ? { documentTitle: source.documentTitle } : {}),
        filter: source.filter,
        capturedAt: source.capturedAt,
        readback: {
          sourceId,
          verifiedFamilies: [...priorVerified].map(([name, verifiedAt]) => ({
            name,
            at: verifiedAt,
          })),
        },
        result: {
          ...source.result,
          families: source.result.families.map((family) => byName.get(family.familyName) ?? family),
          issues: [
            ...source.result.issues.filter(
              (issue) => !issue.familyName || !names.has(issue.familyName),
            ),
            ...verified.issues,
          ],
        },
      },
      sourceId,
    );
  }

  async latestFamilies(work: WorkKey): Promise<FamiliesObservation | null> {
    const key = sha256(workKey(work));
    const id = this.getPointer("families-latest", key);
    if (!id) return null;
    const record = await this.families(id);
    if (workKey(record.work) !== workKey(work)) {
      throw Error("Families observation Work does not match its latest pointer");
    }
    return record;
  }

  async displayedFamilies(work: WorkKey): Promise<FamiliesObservation | null> {
    const key = sha256(workKey(work));
    const id = this.getPointer("families-display", key);
    if (!id) return this.latestFamilies(work);
    const record = await this.families(id);
    if (workKey(record.work) !== workKey(work)) {
      throw Error("Families display belongs to another Work");
    }
    return record;
  }

  async families(id: string): Promise<FamiliesObservation> {
    return (await this.familiesFile(id)).record;
  }

  private async familiesFile(id: string) {
    familyObservationId(id);
    const schema = familiesObservationSchema.refine(
      (record) => record.id === id,
      "Families observation ID does not match its file",
    );
    const blobSha = this.readingBlob(id, "families");
    if (blobSha) {
      const record = this.readCasJson(blobSha, schema, `families/${id}`) as FamiliesObservation;
      const bytes = this.cas.getBytes(blobSha)!;
      return { record, path: this.cas.pathOf(blobSha), bytes };
    }
    const manifest = await this.progressManifest(id);
    if (!manifest) throw missingCapture(`families/${id}`);
    const families = manifest.records.map((hash) => {
      let bytes: Buffer | null;
      try {
        bytes = this.cas.getBytes(hash);
      } catch {
        throw missingCapture(`families/records/${hash}`);
      }
      if (!bytes) throw missingCapture(`families/records/${hash}`);
      return JSON.parse(bytes.toString("utf8")) as unknown;
    });
    const bytes = Buffer.from(JSON.stringify(progressReading(manifest, families)), "utf8");
    const record = schema.parse(JSON.parse(bytes.toString("utf8"))) as FamiliesObservation;
    const materialized = this.cas.putBytes(bytes);
    return { record, path: materialized.path, bytes };
  }

  private async progressManifest(id: string): Promise<ProgressManifest | null> {
    familyObservationId(id);
    const row = this.db.db
      .select({ metadataJson: reading.metadataJson })
      .from(reading)
      .where(and(eq(reading.id, id), eq(reading.kind, "families-progress")))
      .limit(1)
      .get();
    if (!row) return null;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(row.metadataJson);
    } catch {
      return null;
    }
    const parsed = progressManifestSchema.safeParse(parsedJson);
    if (!parsed.success) return null;
    const manifest = parsed.data;
    const progress = manifest.observation.progress;
    if (progress?.state === "reading" && !this.liveReads.has(progress.runId)) {
      manifest.observation.progress = {
        ...progress,
        state: "failed",
        message: "This read is no longer running; read again.",
      };
    }
    return manifest;
  }

  private progressKey(target: DocumentKey, filter: AppliedFilter) {
    return sha256(canonicalRouteInput([target, filter]));
  }

  saveFamiliesProgress(...args: Parameters<CacheReadings["writeFamiliesProgress"]>) {
    return this.admit(() => this.writeFamiliesProgress(...args));
  }

  private async writeFamiliesProgress(
    value: Omit<FamiliesObservation, "id" | "completedAt"> & { progress: FamiliesReadProgress },
  ) {
    if (value.progress.state === "reading") this.liveReads.add(value.progress.runId);
    else this.liveReads.delete(value.progress.runId);

    const nowMs = Date.now();
    const records: string[] = [];
    for (const record of value.result.families) {
      const put = this.cas.putBytes(Buffer.from(JSON.stringify(record), "utf8"));
      records.push(put.sha256);
    }
    const { result: _, ...metadata } = value;
    const completedAt = this.now();
    const id = sha256(JSON.stringify([metadata, completedAt, records]));
    const observation = { ...metadata, id, completedAt };
    const work = workKey(value.work);
    const wKey = sha256(work);
    const pKey = this.progressKey(value.document, value.filter);

    this.db.db.transaction(
      (tx) => {
        for (const hash of records) {
          const info = this.cas.stat(hash);
          if (info) recordBlobRow(this.db.raw, hash, "family-record", info.sizeBytes, nowMs);
        }
        const set = {
          metadataJson: JSON.stringify({ observation, records }),
          state: value.progress.state,
        };
        tx.insert(reading)
          .values({
            id,
            kind: "families-progress",
            scopeKey: work,
            documentKey: value.document,
            filterKey: canonicalRouteInput(value.filter),
            capturedAt: value.capturedAt,
            completedAt,
            ...set,
          })
          .onConflictDoUpdate({ target: reading.id, set })
          .run();
        this.setPointer(tx, "families-progress", pKey, id, completedAt);
        this.setPointer(tx, "families-display", wKey, id, completedAt);
      },
      { behavior: "immediate" },
    );

    this.familiesChanged(work);
    this.matrixChanged(value.document);
    return { ...observation, result: value.result };
  }

  private async familiesProgress(target: DocumentKey, filter: AppliedFilter) {
    const id = this.getPointer("families-progress", this.progressKey(target, filter));
    return id ? ((await this.progressManifest(id))?.observation ?? null) : null;
  }

  async clearFamiliesProgress(target: DocumentKey, filter: AppliedFilter) {
    this.deletePointer("families-progress", this.progressKey(target, filter));
    this.matrixChanged(target);
  }

  async familiesArtifact(id: string): Promise<Buffer> {
    return (await this.familiesFile(id)).bytes;
  }

  async familiesParts(id: string) {
    const manifest = await this.progressManifest(id);
    if (!manifest) return { reading: await this.families(id), records: null };
    return {
      reading: familiesObservationSchema.parse(progressReading(manifest, [])),
      records: manifest.records,
    };
  }

  async familyRecord(hash: string): Promise<Buffer> {
    familyObservationId(hash);
    const bytes = this.cas.getBytes(hash);
    if (!bytes) throw missingCapture(`families/records/${hash}`);
    return bytes;
  }

  async familiesReference(id: string) {
    const { record, path, bytes } = await this.familiesFile(id);
    const { result, ...reading } = record;
    return {
      ...reading,
      familyCount: result.families.length,
      typeCount: result.families.reduce((count, family) => count + family.typeNames.length, 0),
      issueCount: result.issues.length,
      familyIssueCount: result.families.reduce((count, family) => count + family.issues.length, 0),
      partialFamilyCount: result.families.filter((family) => family.isPartial).length,
      page: result.page ?? null,
      valueSemantics:
        "valuesPerType are Revit-formatted display strings: null and empty string differ, and measured values may be rounded. This retained reading is evidence, not edit authority; use an explicit Family capture for exact native model values and dependencies.",
      artifact: artifactOf(path, `/families/readings?id=${id}&format=artifact`, bytes),
      apsParametersCache: (await this.apsParameterCache(id)).reference,
    };
  }

  private async apsParameterCache(
    id: string,
  ): Promise<{ reference: ApsParameterCacheReference; bytes: Buffer | null }> {
    const source = "parameters-service-cache" as const;
    const bytes = await readFile(this.apsCachePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!bytes) {
      return {
        reference: { source, status: "missing", reason: "No saved APS parameter cache exists." },
        bytes: null,
      };
    }
    try {
      const parsed: unknown = JSON.parse(bytes.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || !Array.isArray(Reflect.get(parsed, "Results"))) {
        throw Error("Results array missing");
      }
    } catch {
      return {
        reference: {
          source,
          status: "malformed",
          reason: "Saved APS parameter cache is not valid Parameters Service JSON.",
        },
        bytes: null,
      };
    }
    const modifiedAt = (await stat(this.apsCachePath)).mtime.toISOString();
    const digest = createHash("sha256").update(bytes).digest("hex");
    return {
      reference: {
        source,
        status: "ready",
        modifiedAt,
        artifact: artifactOf(
          this.apsCachePath,
          `/families/readings?id=${id}&format=parameters-cache&sha256=${digest}`,
          bytes,
        ),
      },
      bytes,
    };
  }

  async apsParameterCacheArtifact(id: string, expectedSha256: string): Promise<Buffer> {
    await this.families(id);
    if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw Error("APS cache SHA-256 required");
    const { reference: cache, bytes } = await this.apsParameterCache(id);
    if (cache.status !== "ready") throw Error(cache.reason);
    if (!bytes) throw Error("APS parameter cache bytes are unavailable");
    if (cache.artifact.sha256 !== expectedSha256) {
      throw Error("APS parameter cache changed since this reference; request a fresh reference.");
    }
    return bytes;
  }

  async familiesReadings(): Promise<FamiliesObservationSummary[]> {
    const rows = this.db.db
      .select({ id: reading.id, metadataJson: reading.metadataJson })
      .from(reading)
      .where(eq(reading.kind, "families"))
      .orderBy(desc(reading.completedAt), desc(reading.id))
      .all();
    const readings: FamiliesObservationSummary[] = [];
    for (const row of rows) {
      try {
        readings.push(JSON.parse(row.metadataJson) as FamiliesObservationSummary);
      } catch {
        readings.push(summarizeFamiliesObservation(await this.families(row.id)));
      }
    }
    return readings;
  }
}

/** Effect service for host-wide `cache.db` + CAS reading/observation storage. */
export class CaptureStore extends Context.Service<CaptureStore, CacheReadings>()(
  "pe/CaptureStore",
) {
  static readonly layer = (
    directory: StateDirectory,
    apsCachePath = join(directory.path, "parameters-service-cache.json"),
  ) =>
    Layer.effect(
      CaptureStore,
      Effect.acquireRelease(
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          return new CacheReadings(directory, apsCachePath, () =>
            new Date(clock.currentTimeMillisUnsafe()).toISOString(),
          );
        }),
        (captures) => Effect.promise(() => captures.close()),
      ),
    );
}
