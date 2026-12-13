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
import { sha256Hex, type HeavyReadCache } from "@pe/host-core";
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

export interface FamiliesHeavyStore {
  readonly saveFamiliesProgress: (
    value: Omit<FamiliesObservation, "id" | "completedAt" | "result"> & {
      readonly result: unknown;
    },
  ) => Promise<FamiliesObservation>;
  readonly clearFamiliesProgress: (document: DocumentKey, filter: AppliedFilter) => Promise<void>;
  readonly saveFamilies: (
    value: Omit<FamiliesObservation, "id" | "completedAt" | "result"> & {
      readonly result: unknown;
    },
  ) => Promise<FamiliesObservation>;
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
  const putObservation = async (
    kind: string,
    scope: string,
    value: Omit<FamiliesObservation, "id" | "completedAt" | "result"> & {
      readonly result: unknown;
    },
    indexById: boolean,
  ): Promise<FamiliesObservation> => {
    const completedAt = now();
    // An immutable capture has its own address. The latest index follows the document and
    // filter, so repeating a capture does not mint another basis from the observation clock.
    const id = sha256Hex(crypto.randomUUID());
    const observation = familiesObservationSchema.parse({
      ...value,
      id,
      completedAt,
      result: familiesObservationSchema.shape.result.parse(value.result),
    });
    const basis = canonicalRouteInput({ document: value.document, filter: value.filter });
    const provenance = {
      observedAt: observation.capturedAt,
      // The envelope revision belongs to Work. It cannot attest a Revit document revision.
      documentRevision: null,
      completeness:
        kind === FAMILIES_PROGRESS_KIND ||
        observation.result.page?.isTruncated ||
        observation.result.issues.some((issue) => issue.severity === "Error")
          ? ("partial" as const)
          : ("complete" as const),
    };
    // effect-edge: island, phase 5
    await Effect.runPromise(
      cache.put(cacheKey(kind, scope, basis), familiesObservationCodec, observation, provenance),
    );
    if (indexById) {
      // effect-edge: island, phase 5
      await Effect.runPromise(
        cache.put(
          cacheKey(FAMILIES_BY_ID_KIND, observation.id, observation.id),
          familiesObservationCodec,
          observation,
          provenance,
        ),
      );
    }
    return observation;
  };

  const families = async (id: string): Promise<FamiliesObservation> => {
    // effect-edge: island, phase 5
    const found = await Effect.runPromise(
      cache.latest(FAMILIES_BY_ID_KIND, id, familiesObservationCodec),
    );
    if (Option.isNone(found)) throw Error(`Families observation '${id}' was not found in cache.`);
    return found.value.value;
  };

  const saveFamilies: FamiliesHeavyStore["saveFamilies"] = async (value) => {
    const scope = workKey(value.work);
    const saved = await putObservation(HEAVY_READ_KINDS.loadedFamilies, scope, value, true);
    notifyCaptureChanged({ kind: "families-reading", id: scope });
    return saved;
  };

  return {
    saveFamiliesProgress: (value) =>
      putObservation(
        FAMILIES_PROGRESS_KIND,
        progressScope(value.document, value.filter),
        value,
        false,
      ),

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
          sourceId,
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
  readonly schedule: (id: string) => Promise<ScheduleReading>;
  readonly scheduleHistory: (workspaceId: string) => Promise<ScheduleHistoryRow[]>;
  readonly scheduleWork: (workspaceId: string) => Promise<ScheduleReading | null>;
}

/** Schedules heavy-read store backed 100% by `HeavyReadCache` (`HEAVY_READ_KINDS.schedule`). */
export function makeScheduleHeavyStore(cache: HeavyReadCache["Service"]): ScheduleHeavyStore {
  const schedule = async (id: string): Promise<ScheduleReading> => {
    scheduleReadingSchema.shape.id.parse(id);
    // effect-edge: island, phase 5
    const found = await Effect.runPromise(
      cache.latest(SCHEDULE_BY_ID_KIND, id, scheduleReadingCodec),
    );
    if (Option.isNone(found)) {
      throw Error(
        `Schedule reading ${id.slice(0, 12)} lacks the per-target evidence a push needs; re-read the schedule.`,
      );
    }
    return found.value.value;
  };

  const scheduleHistory = async (workspaceId: string): Promise<ScheduleHistoryRow[]> => {
    // effect-edge: island, phase 5
    const found = await Effect.runPromise(
      cache.latest(SCHEDULE_HISTORY_KIND, workspaceId, scheduleHistoryCodec),
    );
    return Option.isSome(found) ? [...found.value.value] : [];
  };

  return {
    saveSchedule: async (raw) => {
      const reading = scheduleReadingSchema.parse(raw);
      // effect-edge: island, phase 5
      await Effect.runPromise(
        cache.put(
          cacheKey(HEAVY_READ_KINDS.schedule, reading.workspaceId, reading.id),
          scheduleReadingCodec,
          reading,
        ),
      );
      // effect-edge: island, phase 5
      await Effect.runPromise(
        cache.put(
          cacheKey(SCHEDULE_BY_ID_KIND, reading.id, reading.id),
          scheduleReadingCodec,
          reading,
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
          cacheKey(SCHEDULE_HISTORY_KIND, reading.workspaceId, `${reading.id}:history`),
          scheduleHistoryCodec,
          next,
        ),
      );
      return reading;
    },
    schedule,
    scheduleHistory,
    scheduleWork: async (workspaceId) => {
      // effect-edge: island, phase 5
      const found = await Effect.runPromise(
        cache.latest(HEAVY_READ_KINDS.schedule, workspaceId, scheduleReadingCodec),
      );
      return Option.isSome(found) ? found.value.value : null;
    },
  };
}
