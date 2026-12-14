/**
 * Typed heavy-read cache facades over `@pe/host-core`'s `HeavyReadCache` (ADR 0072, P-025).
 * Replaces legacy `CacheReadings` for Loaded Families, Parameter Links, and Schedules.
 */
import {
  canonicalRouteInput,
  familiesObservationSchema,
  familyCaptureSchema,
  scheduleReadingSchema,
  workKey,
  type AppliedFilter,
  type DocumentKey,
  type FamiliesObservation,
  type FamilyCapture,
  type ScheduleReading,
  type WorkKey,
} from "@pe/host-contracts/agent";
import {
  documentFreshnessVersion,
  Refused,
  sha256Hex,
  type CacheObservation,
  type FleetDocument,
  type HeavyReadCache,
} from "@pe/host-core";
import { cacheKey, HEAVY_READ_KINDS, jsonCacheCodec } from "@pe/host-core/cache";
import { Effect, Option } from "effect";
import { z } from "zod";
import { notifyCaptureChanged } from "./feed.ts";

const familiesObservationCodec = jsonCacheCodec<FamiliesObservation>((raw) =>
  familiesObservationSchema.parse(raw),
);
const familyCaptureCodec = jsonCacheCodec<FamilyCapture>((raw) => familyCaptureSchema.parse(raw));
const scheduleReadingCodec = jsonCacheCodec<ScheduleReading>((raw) =>
  scheduleReadingSchema.parse(raw),
);
const scheduleHistoryRowSchema = z.object({
  id: z.string(),
  at: z.string(),
  label: z.string(),
});
type ScheduleHistoryRow = z.output<typeof scheduleHistoryRowSchema>;
const scheduleHistoryCodec = jsonCacheCodec<ReadonlyArray<ScheduleHistoryRow>>((raw) =>
  z.array(scheduleHistoryRowSchema).parse(raw),
);

const FAMILIES_BY_ID_KIND = "loaded-families-by-id";
const FAMILIES_PROGRESS_KIND = "loaded-families-progress";
const FAMILY_CAPTURE_KIND = "family-capture";
const FAMILY_CAPTURE_BY_ID_KIND = "family-capture-by-id";
const SCHEDULE_BY_ID_KIND = "schedule-by-id";
const SCHEDULE_HISTORY_KIND = "schedule-history";

const progressScope = (document: DocumentKey, filter: AppliedFilter) =>
  `${document}:${canonicalRouteInput(filter)}`;

type ObservationInput = Omit<FamiliesObservation, "id" | "completedAt" | "result"> & {
  readonly result: unknown;
};

// Failed/cancelled progress and partial results must reach all waiters without becoming hits.
class UncachedFamilies extends Refused {
  constructor(readonly reading: FamiliesObservation) {
    super({ problem: "families.incomplete", status: 409, message: "Incomplete Families read" });
  }
}

export interface FamiliesHeavyStore {
  readonly getOrComputeFamilies: (
    base: Pick<FamiliesObservation, "work" | "document" | "filter" | "capturedAt">,
    row: FleetDocument,
    compute: () => Promise<ObservationInput>,
    verify: (saved: FamiliesObservation) => void,
  ) => Promise<FamiliesObservation>;
  readonly saveFamiliesProgress: (value: ObservationInput) => Promise<FamiliesObservation>;
  readonly clearFamiliesProgress: (document: DocumentKey, filter: AppliedFilter) => Promise<void>;
  readonly saveFamilies: (value: ObservationInput) => Promise<FamiliesObservation>;
  readonly latestFamilies: (work: WorkKey) => Promise<FamiliesObservation | null>;
  readonly families: (id: string) => Promise<FamiliesObservation>;
  readonly saveFamiliesReadback: (
    sourceId: string,
    document: DocumentKey,
    familyNames: readonly string[],
    at: string,
    result: unknown,
  ) => Promise<FamiliesObservation>;
  readonly family: (id: string) => Promise<FamilyCapture>;
  readonly familyReadings: (scope: WorkKey) => Promise<FamilyCapture | null>;
  readonly saveFamily: (
    value: Omit<FamilyCapture, "id">,
    current?: () => Promise<void>,
  ) => Promise<FamilyCapture>;
}

/** Loaded Families & Parameter Links heavy-read store backed 100% by `HeavyReadCache`. */
export function makeFamiliesHeavyStore(
  cache: HeavyReadCache["Service"],
  now: () => string = () => new Date().toISOString(),
): FamiliesHeavyStore {
  const capture = (value: ObservationInput) =>
    familiesObservationSchema.parse({
      ...value,
      id: sha256Hex(crypto.randomUUID()),
      completedAt: now(),
    });
  const partial = (observation: FamiliesObservation) =>
    observation.result.page?.isTruncated ||
    observation.result.issues.some((issue) => issue.severity === "Error");
  const indexById = (observation: FamiliesObservation, provenance: CacheObservation) =>
    cache.put(
      cacheKey(FAMILIES_BY_ID_KIND, observation.id, observation.id),
      familiesObservationCodec,
      observation,
      provenance,
    );

  const families = async (id: string): Promise<FamiliesObservation> => {
    // effect-edge: island, phase 5
    const found = await Effect.runPromise(
      cache.latest(FAMILIES_BY_ID_KIND, id, familiesObservationCodec),
    );
    if (Option.isNone(found)) throw Error(`Families observation '${id}' was not found in cache.`);
    return found.value.value;
  };

  const publish = async (saved: FamiliesObservation, provenance: CacheObservation) => {
    const scope = workKey(saved.work);
    // Direct saves and merged readbacks cannot attest a complete Revit revision.
    const basis = canonicalRouteInput({
      document: saved.document,
      filter: saved.filter,
      freshness: null,
    });
    // effect-edge: island, phase 5
    await Effect.runPromise(
      indexById(saved, provenance).pipe(
        Effect.andThen(
          cache.put(
            cacheKey(HEAVY_READ_KINDS.loadedFamilies, scope, basis),
            familiesObservationCodec,
            saved,
            provenance,
          ),
        ),
      ),
    );
    notifyCaptureChanged({ kind: "families-reading", id: scope });
    return saved;
  };
  const saveFamilies: FamiliesHeavyStore["saveFamilies"] = async (value) => {
    const saved = capture(value);
    return publish(saved, {
      observedAt: saved.capturedAt,
      documentRevision: null,
      completeness: partial(saved) ? "partial" : "complete",
    });
  };

  return {
    getOrComputeFamilies: async ({ work, document, filter, capturedAt }, row, compute, verify) => {
      const scope = workKey(work);
      const basis = canonicalRouteInput({
        document,
        filter,
        freshness: documentFreshnessVersion(row),
      });
      const key = cacheKey(HEAVY_READ_KINDS.loadedFamilies, scope, basis);
      const verified = jsonCacheCodec<FamiliesObservation>((raw) => {
        const saved = familiesObservationSchema.parse(raw);
        verify(saved);
        return saved;
      });
      const provenance: CacheObservation = {
        observedAt: capturedAt,
        documentRevision: row.changeRevision,
        completeness: "complete",
      };
      const collect = Effect.gen(function* () {
        const value = yield* Effect.promise(compute);
        if (value.progress?.state !== "complete")
          return yield* new UncachedFamilies(familiesObservationSchema.parse(value));
        const saved = capture({ ...value, epoch: row.epoch });
        if (partial(saved)) {
          yield* Effect.promise(() => publish(saved, { ...provenance, completeness: "partial" }));
          return yield* new UncachedFamilies(saved);
        }
        yield* indexById(saved, provenance);
        return saved;
      });
      // effect-edge: island, phase 5
      return Effect.runPromise(
        Effect.gen(function* () {
          const result = yield* cache.getOrCompute(key, verified, collect, provenance);
          if (result.reused) {
            // Returning to a previous filter must also bind Work to that capture.
            const latest = yield* cache.latest(key.kind, scope, familiesObservationCodec);
            if (Option.isNone(latest) || latest.value.digest === key.digest) return result.value;
            yield* cache.put(key, familiesObservationCodec, result.value, result.observation);
          }
          notifyCaptureChanged({ kind: "families-reading", id: scope });
          return result.value;
        }).pipe(
          Effect.catch((error) =>
            error instanceof UncachedFamilies ? Effect.succeed(error.reading) : Effect.fail(error),
          ),
        ),
      );
    },

    saveFamiliesProgress: async (value) => {
      const saved = capture(value);
      const scope = progressScope(value.document, value.filter);
      // effect-edge: island, phase 5
      await Effect.runPromise(
        cache.put(cacheKey(FAMILIES_PROGRESS_KIND, scope, scope), familiesObservationCodec, saved, {
          observedAt: saved.capturedAt,
          documentRevision: null,
          completeness: "partial",
        }),
      );
      return saved;
    },

    clearFamiliesProgress: async (document, filter) => {
      // effect-edge: island, phase 5
      await Effect.runPromise(
        cache.invalidateScope(progressScope(document, filter), FAMILIES_PROGRESS_KIND),
      );
    },

    saveFamilies,

    latestFamilies: async (work) => {
      // effect-edge: island, phase 5
      const found = await Effect.runPromise(
        cache.latest(HEAVY_READ_KINDS.loadedFamilies, workKey(work), familiesObservationCodec),
      );
      return Option.isSome(found) ? found.value.value : null;
    },

    families,

    saveFamiliesReadback: async (sourceId, document, familyNames, at, result) => {
      const source = await families(sourceId);
      if (source.document !== document)
        throw Error("Families readback belongs to another document");
      const verified = familiesObservationSchema.shape.result.parse(result);
      const names = new Set(familyNames);
      if (
        !names.size ||
        verified.page?.isTruncated ||
        verified.issues.some((issue) => issue.severity === "Error") ||
        verified.families.some((family) => !names.has(family.familyName))
      ) {
        throw Error("Families readback returned incomplete or mismatched family records.");
      }
      const updatedByName = new Map(verified.families.map((f) => [f.familyName, f]));
      const mergedFamilies = source.result.families.map(
        (existing) => updatedByName.get(existing.familyName) ?? existing,
      );
      const priorVerified = new Map<string, string>(
        (source.readback?.verifiedFamilies ?? []).map((entry) => [entry.name, entry.at]),
      );
      for (const name of names) priorVerified.set(name, at);
      return saveFamilies({
        work: source.work,
        document,
        ...(source.documentTitle ? { documentTitle: source.documentTitle } : {}),
        filter: source.filter,
        capturedAt: source.capturedAt,
        readback: {
          // A batch can merge several partial readbacks into one reviewed capture.
          sourceId: source.readback?.sourceId ?? sourceId,
          verifiedFamilies: [...priorVerified].map(([name, verifiedAt]) => ({
            name,
            at: verifiedAt,
          })),
        },
        result: { ...source.result, families: mergedFamilies },
      });
    },

    family: async (id) => {
      // effect-edge: island, phase 5
      const found = await Effect.runPromise(
        cache.latest(FAMILY_CAPTURE_BY_ID_KIND, id, familyCaptureCodec),
      );
      if (Option.isNone(found)) throw Error(`Family capture '${id}' was not found in cache.`);
      return found.value.value;
    },

    familyReadings: async (scope) => {
      // effect-edge: island, phase 5
      const found = await Effect.runPromise(
        cache.latest(FAMILY_CAPTURE_KIND, canonicalRouteInput(scope), familyCaptureCodec),
      );
      return Option.isSome(found) ? found.value.value : null;
    },

    saveFamily: async (value, current) => {
      const id = sha256Hex(crypto.randomUUID());
      const capture = familyCaptureSchema.parse({ id, ...value });
      await current?.();
      // effect-edge: island, phase 5
      await Effect.runPromise(
        cache.put(
          cacheKey(
            FAMILY_CAPTURE_KIND,
            canonicalRouteInput(value.key),
            canonicalRouteInput(value.provenance),
          ),
          familyCaptureCodec,
          capture,
          { observedAt: value.capturedAt, documentRevision: null, completeness: "unknown" },
        ),
      );
      // effect-edge: island, phase 5
      await Effect.runPromise(
        cache.put(cacheKey(FAMILY_CAPTURE_BY_ID_KIND, id, id), familyCaptureCodec, capture),
      );
      return capture;
    },
  };
}

export interface ScheduleHeavyStore {
  readonly saveSchedule: (reading: ScheduleReading) => Promise<ScheduleReading>;
  readonly getOrComputeSchedule: (
    row: FleetDocument,
    query: unknown,
    compute: (capturedAt: string) => Promise<ScheduleReading>,
    reusable: boolean,
  ) => Promise<ScheduleReading>;
  readonly schedule: (id: string) => Promise<ScheduleReading>;
  readonly scheduleHistory: (workspaceId: string) => Promise<ScheduleHistoryRow[]>;
  readonly scheduleWork: (workspaceId: string) => Promise<ScheduleReading | null>;
}

/** Schedules heavy-read store backed 100% by `HeavyReadCache` (`HEAVY_READ_KINDS.schedule`). */
export function makeScheduleHeavyStore(cache: HeavyReadCache["Service"]): ScheduleHeavyStore {
  const findSchedule = async (id: string): Promise<ScheduleReading | null> => {
    scheduleReadingSchema.shape.id.parse(id);
    // effect-edge: island, phase 5
    const found = await Effect.runPromise(
      cache.latest(SCHEDULE_BY_ID_KIND, id, scheduleReadingCodec),
    );
    return Option.isSome(found) ? found.value.value : null;
  };

  const schedule = async (id: string): Promise<ScheduleReading> => {
    const found = await findSchedule(id);
    if (!found) {
      throw Error(
        `Schedule reading ${id.slice(0, 12)} lacks the per-target evidence a push needs; re-read the schedule.`,
      );
    }
    return found;
  };

  const scheduleHistory = async (workspaceId: string): Promise<ScheduleHistoryRow[]> => {
    // effect-edge: island, phase 5
    const found = await Effect.runPromise(
      cache.latest(SCHEDULE_HISTORY_KIND, workspaceId, scheduleHistoryCodec),
    );
    return Option.isSome(found) ? [...found.value.value] : [];
  };

  const saveSchedule = async (
    raw: ScheduleReading,
    documentRevision: number | null = null,
  ): Promise<ScheduleReading> => {
    const reading = scheduleReadingSchema.parse(raw);
    const provenance: CacheObservation = {
      observedAt: reading.capturedAt,
      documentRevision,
      completeness: reading.snapshot.truncated ? "partial" : "complete",
    };
    // effect-edge: island, phase 5
    await Effect.runPromise(
      cache.put(
        cacheKey(SCHEDULE_BY_ID_KIND, reading.id, reading.id),
        scheduleReadingCodec,
        reading,
        provenance,
      ),
    );
    const prior = await scheduleHistory(reading.workspaceId);
    const next: ScheduleHistoryRow[] = [
      { id: reading.id, at: reading.capturedAt, label: "grid read" },
      ...prior.filter((row) => row.id !== reading.id),
    ].slice(0, 50);
    // effect-edge: island, phase 5
    await Effect.runPromise(
      cache.put(
        cacheKey(SCHEDULE_HISTORY_KIND, reading.workspaceId, reading.workspaceId),
        scheduleHistoryCodec,
        next,
        provenance,
      ),
    );
    return reading;
  };

  return {
    saveSchedule,
    getOrComputeSchedule: async (row, query, compute, reusable) => {
      // The workspace depends on the unique id returned by Revit. The document is
      // known before dispatch and scopes invalidation for all its schedule queries.
      const document = row.act.key;
      const basis = canonicalRouteInput({
        document,
        freshness: documentFreshnessVersion(row),
        query,
      });
      const key = cacheKey(HEAVY_READ_KINDS.schedule, document, basis);
      const provenance = {
        observedAt: new Date().toISOString(),
        documentRevision: row.changeRevision,
        completeness: "unknown" as CacheObservation["completeness"],
      };
      const collect = Effect.promise(async () => {
        const reading = await saveSchedule(
          await compute(provenance.observedAt),
          row.changeRevision,
        );
        provenance.completeness = reading.snapshot.truncated ? "partial" : "complete";
        return reading;
      });
      // effect-edge: island, phase 5
      return Effect.runPromise(
        reusable
          ? cache
              .getOrCompute(key, scheduleReadingCodec, collect, provenance)
              .pipe(Effect.map((result) => result.value))
          : collect,
      );
    },
    schedule,
    scheduleHistory,
    scheduleWork: async (workspaceId) => {
      const [latest] = await scheduleHistory(workspaceId);
      return latest ? findSchedule(latest.id) : null;
    },
  };
}

const SPACE_SCENE_ARTIFACT_RE = /^[a-f0-9]{64}$/;

const spaceSceneCodec = jsonCacheCodec<Record<string, unknown>>((raw) => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Space scene cache entry must be a JSON object.");
  }
  return raw as Record<string, unknown>;
});

class UncachedSpaceScene extends Refused {
  constructor(readonly value: unknown) {
    super({
      problem: "space-scene.uncached",
      status: 409,
      message: "Uncacheable space scene read",
    });
  }
}

export function extractSpaceSceneArtifactId(value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const scene = (value as { readonly scene?: unknown }).scene;
  if (scene === null || typeof scene !== "object" || Array.isArray(scene)) return null;
  const artifactId = (scene as { readonly artifactId?: unknown }).artifactId;
  const bytes = (scene as { readonly bytes?: unknown }).bytes;
  if (
    typeof artifactId === "string" &&
    SPACE_SCENE_ARTIFACT_RE.test(artifactId) &&
    typeof bytes === "number" &&
    bytes > 0
  ) {
    return artifactId;
  }
  return null;
}

/**
 * Singleflight + persistent `HeavyReadCache` facade for `revit.detail.space-scene`
 * (`HEAVY_READ_KINDS.spaceScene`). Keyed by `(document, documentFreshnessVersion(row), canonicalRequest)`
 * and verified against `hasArtifact(artifactId)` so pruned `.bin` files never serve dead links.
 */
export function cachedSpaceSceneRead<R>(
  cache: HeavyReadCache["Service"],
  row: FleetDocument,
  request: unknown,
  hasArtifact: (artifactId: string) => boolean,
  compute: () => Effect.Effect<unknown, Refused, R>,
): Effect.Effect<{ readonly value: unknown; readonly reused: boolean }, Refused, R> {
  const document = row.act.key;
  const basis = canonicalRouteInput({
    document,
    freshness: documentFreshnessVersion(row),
    request: request ?? {},
  });
  const key = cacheKey(HEAVY_READ_KINDS.spaceScene, document, basis);
  const provenance: CacheObservation = {
    observedAt: new Date().toISOString(),
    documentRevision: row.changeRevision,
    completeness: "unknown",
  };

  return Effect.gen(function* () {
    const existing = yield* cache
      .get(key, spaceSceneCodec)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(existing)) {
      const artifactId = extractSpaceSceneArtifactId(existing.value.value);
      if (artifactId !== null && hasArtifact(artifactId)) {
        return { value: existing.value.value, reused: true };
      }
      yield* cache.invalidateScope(key.scope, key.kind, key.digest).pipe(Effect.ignore);
    }

    const collect = Effect.gen(function* () {
      const value = yield* compute();
      const artifactId = extractSpaceSceneArtifactId(value);
      if (artifactId === null || !hasArtifact(artifactId)) {
        return yield* new UncachedSpaceScene(value);
      }
      return value as Record<string, unknown>;
    });

    return yield* cache.getOrCompute(key, spaceSceneCodec, collect, provenance).pipe(
      Effect.map((result) => ({ value: result.value as unknown, reused: result.reused })),
      Effect.catchIf(
        (error): error is UncachedSpaceScene => error instanceof UncachedSpaceScene,
        (uncached) => Effect.succeed({ value: uncached.value, reused: false }),
      ),
    );
  });
}
