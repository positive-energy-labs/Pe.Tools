/**
 * `RehearsalOutcomes` (ADR 0075, J9): what native rehearsals learned, durable in pe.db `kv`.
 *
 * - One row per run id (the primary key refuses a second, different row for one run); an index per
 *   alternative revision in record order. Only build admission reads the placement input stored
 *   with the outcome. The bare created set stays in its own row (`trialElements`).
 * - The run first, its region after: a run is durable (its standing, its created elements) before
 *   any byte of its region is published, so a crash never loses an incident. The region attaches
 *   only to a `confirmed` run, only once the capture is stored with `origin: rehearsal` of this exact
 *   run and recipe (bytes before references). `SpaceObservations` never indexes it for real lookups,
 *   so observed reality cannot reach it by basis, model state or point. A crash between the two
 *   leaves a confirmed run without its region: asked, it answers a `missing-observation` gap.
 * - An alternative revision's recipe is pinned by its first run that opened a rehearsal group in
 *   Revit (native's digest of the recipe it ran); a run that opened nothing pins nothing. A run of
 *   another recipe on a pinned revision is still kept (an incident is never lost), but never
 *   `confirmed` for that revision, and its caller is refused `rehearsal.recipe-mismatch`.
 *   The revision's rehearsal is its newest `confirmed` run; older runs and incidents stay readable
 *   as history, never as the answer. An edited recipe is a new revision with its own runs.
 * - Native's digest covers `regionCapture`, `systemIds` and `optionCount` as well as the edits: the
 *   recipe is what was checked, so another region, other systems or another option count on one
 *   revision is another recipe (edit the alternative). The host keeps native's digest whole and
 *   never splits it.
 *
 * Portable: no Node module.
 */
import { canonicalRouteInput, placementIntentJsonSchema } from "@pe/host-contracts/agent";
import type { RehearsalNativeRun } from "@pe/host-contracts/generated";
import { z } from "zod";
import { and, desc, eq, gt, lt } from "drizzle-orm";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { historyKv } from "../history/schema.ts";
import { padSeq } from "../history/answer-timeline.ts";
import { AuthorityDb, type CoreDb, type Sync } from "../ports.ts";
import { Refused } from "../services.ts";
import { readKv, SpaceObservations } from "../space/observations.ts";
import type { FactClock } from "../reads/fact-clock.ts";
import { makeMovedFacts } from "../reads/reading-facts.ts";
import { feedDep } from "@pe/host-contracts/agent/feed";
import {
  checkSavedFileInvariant,
  rehearsalBindingIncidentSchema,
  rehearsalRunBaseSchema,
  trialElementsSchema,
  type RehearsalAlternative,
  type RehearsalBindingIncident,
  type RehearsalRun,
  type SavedFileIdentity,
  type TrialElements,
} from "./outcome.ts";

const NS_RUN = "rehearsal_run";
const NS_ALT = "rehearsal_alt";
const NS_REGION = "rehearsal_region";
const NS_SEQ = "rehearsal_seq";
const NS_PIN = "rehearsal_pin";
const NS_CREATED = "rehearsal_created";
const NS_INCIDENT = "rehearsal_incident";
const SEQ_KEY = "record";

/** Fully specified at admission, including the native ConvertDraft default. */
export const rehearsedPlacementSchema = z.strictObject({
  level: z.string().refine((level) => level.trim().length > 0),
  intentJson: placementIntentJsonSchema.nullable(),
  convertDraft: z.boolean(),
}) satisfies z.ZodType<Required<RehearsalNativeRun.Req.PlacementRehearsalRecipe>>;
export type RehearsedPlacement = z.infer<typeof rehearsedPlacementSchema>;
interface StoredRehearsal {
  readonly run: RehearsalRun;
  readonly placement: RehearsedPlacement | null;
}

/** A run as recorded, before the store stamps its order; its region attaches afterwards. */
export type RehearsalRecord = Omit<
  RehearsalRun,
  "seq" | "recordedMs" | "observationId" | "savedFile"
> & {
  readonly savedFile?: SavedFileIdentity | null;
};

/** A binding contradiction incident as recorded before the store stamps its clock. */
export type RehearsalBindingIncidentRecord = Omit<RehearsalBindingIncident, "recordedMs">;

/** A kept run, and the refusal its caller gets when it ran another recipe than its revision's. */
export interface RehearsalRecorded {
  readonly run: RehearsalRun;
  readonly mismatch: Refused | null;
}

/** Every run of one alternative revision, newest first, and the one that answers for it. */
export interface RevisionRehearsals {
  readonly alternative: RehearsalAlternative;
  /** The revision's pinned recipe; null before any run of it was kept. */
  readonly recipeSha256: string | null;
  /** The newest confirmed run, unless an unreadable newer entry obscures it. */
  readonly rehearsal: RehearsalRun | null;
  /** The answering run, or the latest known incident when none answers. */
  readonly standing: RehearsalRun | null;
  readonly runs: ReadonlyArray<RehearsalRun>;
}

export class RehearsalOutcomes extends Context.Service<
  RehearsalOutcomes,
  {
    /**
     * Durable once returned, with its private created set; an identical re-record answers the
     * stored row, never a second one.
     */
    readonly record: (
      run: RehearsalRecord,
      created: TrialElements,
      placement?: RehearsedPlacement | null,
    ) => Effect.Effect<RehearsalRecorded, Refused>;
    /** Names a confirmed run's stored region capture; once, and only with that capture. */
    readonly attachRegion: (
      run: string,
      observationId: string,
    ) => Effect.Effect<RehearsalRun, Refused>;
    readonly get: (run: string) => Effect.Effect<Option.Option<RehearsalRun>, Refused>;
    readonly forBuild: (run: string) => Effect.Effect<Option.Option<StoredRehearsal>, Refused>;
    /** The run's private created set, bare: only `trial.ts` reads it, to re-spell an answer. */
    readonly trialElements: (run: string) => Effect.Effect<Option.Option<TrialElements>, Refused>;
    readonly ofRevision: (
      alternative: RehearsalAlternative,
    ) => Effect.Effect<RevisionRehearsals, Refused>;
    /**
     * Quarantines a reply that contradicted its admitted binding without pinning or writing any
     * rehearsal run rows; inspectable by run id or alternative revision.
     */
    readonly recordIncident: (
      incident: RehearsalBindingIncidentRecord,
    ) => Effect.Effect<RehearsalBindingIncident, Refused>;
    readonly getIncident: (
      run: string,
    ) => Effect.Effect<Option.Option<RehearsalBindingIncident>, Refused>;
    readonly incidentsOf: (
      alternative: RehearsalAlternative,
    ) => Effect.Effect<ReadonlyArray<RehearsalBindingIncident>, Refused>;
  }
>()("pe/RehearsalOutcomes") {}

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const unavailable = (message: string) => () => refused("rehearsal.unavailable", 503, message);

const altKey = (alternative: RehearsalAlternative) =>
  `${alternative.id}\0${padSeq(alternative.revision)}`;
const altHead = (alternative: RehearsalAlternative) => `${altKey(alternative)}\0`;
/** The revision's recipe and the refusal another recipe's caller gets. */
const recipeConflict = (
  pinned: string | null,
  run: {
    readonly run: string;
    readonly recipeSha256: string;
    readonly alternative: RehearsalAlternative;
  },
) =>
  pinned === null || pinned === run.recipeSha256
    ? null
    : refused(
        "rehearsal.recipe-mismatch",
        409,
        `Rehearsal ${run.run} ran recipe ${run.recipeSha256}; alternative ${run.alternative.id} revision ${run.alternative.revision} is pinned to recipe ${pinned}. Edit the alternative to rehearse another recipe.`,
      );
/** A run row as stored: its region is its own row, written once the capture is stored. */
const storedRunSchema = rehearsalRunBaseSchema
  .omit({ observationId: true })
  // An outcome can stand as history without giving a build any placement authority.
  .extend({ placement: rehearsedPlacementSchema.nullish() })
  .superRefine(checkSavedFileInvariant);
const storedRun = (db: CoreDb, run: string): StoredRehearsal | undefined => {
  const value = readKv(db, NS_RUN, run);
  if (value === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    return undefined;
  }
  const parsed = storedRunSchema.safeParse(raw);
  if (!parsed.success || parsed.data.run !== run) return undefined;
  const { placement, ...row } = parsed.data;
  return {
    run: { ...row, observationId: readKv(db, NS_REGION, run) ?? null },
    placement: placement ?? null,
  };
};
const runOf = (db: CoreDb, run: string) => storedRun(db, run)?.run;
const createdOf = (db: CoreDb, run: string): TrialElements | undefined => {
  const value = readKv(db, NS_CREATED, run);
  return value === undefined ? undefined : trialElementsSchema.parse(JSON.parse(value));
};
const incidentOf = (db: CoreDb, run: string): RehearsalBindingIncident | undefined => {
  const value = readKv(db, NS_INCIDENT, run);
  return value === undefined ? undefined : rehearsalBindingIncidentSchema.parse(JSON.parse(value));
};
type NormalizedRehearsalRecord = Omit<RehearsalRun, "seq" | "recordedMs" | "observationId">;
/** What a row claims, apart from when the store took it and the region attached later. */
const sameRecord = (
  a: NormalizedRehearsalRecord,
  created: TrialElements,
  b: RehearsalRun,
  storedCreated: TrialElements | undefined,
) => {
  const { seq: _, recordedMs: __, observationId: ___, ...stored } = b;
  return (
    canonicalRouteInput(a) === canonicalRouteInput(stored) &&
    canonicalRouteInput(created) === canonicalRouteInput(storedCreated ?? null)
  );
};
const sameIncident = (a: RehearsalBindingIncidentRecord, b: RehearsalBindingIncident) => {
  const { recordedMs: _, ...stored } = b;
  return canonicalRouteInput(a) === canonicalRouteInput(stored);
};
/** Another recipe's run on a pinned revision: kept as it stood, never confirmed for it. */
const offRecipe = (run: NormalizedRehearsalRecord, mismatch: Refused): NormalizedRehearsalRecord =>
  run.state === "confirmed" ? { ...run, state: "refused", reason: mismatch.message } : run;

const makeRehearsalOutcomes = Effect.gen(function* () {
  const authority = yield* AuthorityDb;
  const observations = yield* SpaceObservations;
  // A recorded run moves its document's Timeline (`feedDep.document`).
  const moved = yield* makeMovedFacts;

  const read = <A>(label: string, f: (db: CoreDb) => Sync<A>) =>
    authority.read(f).pipe(Effect.mapError(unavailable(label)));

  const record = Effect.fn("RehearsalOutcomes.record")(function* (
    run: RehearsalRecord,
    created: TrialElements,
    placement: RehearsedPlacement | null = null,
  ): Effect.fn.Return<RehearsalRecorded, Refused> {
    const fence = yield* authority.fence.pipe(Effect.mapError(unavailable("Authority fence")));
    if (!fence.open) return yield* refused("rehearsal.fenced", 409, fence.reason);
    const recordedMs = yield* Clock.currentTimeMillis;
    const normalized: NormalizedRehearsalRecord = { ...run, savedFile: run.savedFile ?? null };
    const valid = storedRunSchema.safeParse({ ...normalized, placement, seq: 1, recordedMs });
    const validCreated = trialElementsSchema.safeParse(created);
    if (!valid.success || !validCreated.success)
      return yield* refused(
        "rehearsal.invalid",
        400,
        `Rehearsal ${run.run}: ${(valid.error ?? validCreated.error)!.message}`,
      );
    const result = yield* authority
      .tx("rehearsal.record", (tx) => {
        const pinned = readKv(tx, NS_PIN, altKey(normalized.alternative)) ?? null;
        const mismatch = recipeConflict(pinned, normalized);
        const kept = mismatch ? offRecipe(normalized, mismatch) : normalized;
        const existing = storedRun(tx, normalized.run);
        if (existing)
          return canonicalRouteInput(placement) === canonicalRouteInput(existing.placement) &&
            sameRecord(kept, created, existing.run, createdOf(tx, normalized.run))
            ? { kind: "stored" as const, row: existing.run, mismatch }
            : { kind: "conflict" as const };
        const seq = Number(readKv(tx, NS_SEQ, SEQ_KEY) ?? 0) + 1;
        const row = { ...kept, seq, recordedMs };
        // Only a run that opened a rehearsal group ran its recipe: one that opened nothing pins nothing.
        const pins = pinned === null && normalized.restoration.opened;
        tx.insert(historyKv)
          .values([
            {
              ns: NS_RUN,
              key: normalized.run,
              value: JSON.stringify(placement ? { ...row, placement } : row),
            },
            { ns: NS_CREATED, key: normalized.run, value: JSON.stringify(validCreated.data) },
            {
              ns: NS_ALT,
              key: `${altHead(normalized.alternative)}${padSeq(seq)}`,
              value: normalized.run,
            },
            ...(pins
              ? [
                  {
                    ns: NS_PIN,
                    key: altKey(normalized.alternative),
                    value: normalized.recipeSha256,
                  },
                ]
              : []),
          ])
          .returning({ key: historyKv.key })
          .all();
        tx.insert(historyKv)
          .values({ ns: NS_SEQ, key: SEQ_KEY, value: String(seq) })
          .onConflictDoUpdate({
            target: [historyKv.ns, historyKv.key],
            set: { value: String(seq) },
          })
          .returning({ key: historyKv.key })
          .all();
        moved(tx, [feedDep.document(row.document)], recordedMs);
        return { kind: "stored" as const, row: { ...row, observationId: null }, mismatch };
      })
      .pipe(Effect.mapError(unavailable("Rehearsal outcome could not be committed")));
    if (result.kind === "conflict")
      return yield* refused(
        "rehearsal.conflict",
        409,
        `Rehearsal ${run.run} is already recorded with another outcome.`,
      );
    return { run: result.row, mismatch: result.mismatch };
  });

  const attachRegion = Effect.fn("RehearsalOutcomes.attachRegion")(function* (
    run: string,
    observationId: string,
  ): Effect.fn.Return<RehearsalRun, Refused> {
    const fence = yield* authority.fence.pipe(Effect.mapError(unavailable("Authority fence")));
    if (!fence.open) return yield* refused("rehearsal.fenced", 409, fence.reason);
    // Bytes before references: the region is stored, and is this run's own trial evidence.
    const found = yield* observations.getById(observationId);
    if (Option.isNone(found))
      return yield* refused(
        "rehearsal.invalid",
        409,
        `Region capture ${observationId} is not stored; publish it before naming it.`,
      );
    const result = yield* authority
      .tx("rehearsal.region", (tx) => {
        const row = runOf(tx, run);
        if (!row) return `Rehearsal ${run} is not kept.`;
        const { origin, document } = found.value;
        if (
          origin.kind !== "rehearsal" ||
          origin.run !== row.run ||
          origin.recipeSha256 !== row.recipeSha256 ||
          document !== row.document
        )
          return `Region capture ${observationId} is not rehearsal ${run}'s evidence of its document and recipe.`;
        if (row.state !== "confirmed")
          return `Rehearsal ${run} is ${row.state}; only a confirmed run keeps its region.`;
        if (row.observationId !== null && row.observationId !== observationId)
          return `Rehearsal ${run} already names region capture ${row.observationId}.`;
        if (row.observationId === null)
          tx.insert(historyKv)
            .values({ ns: NS_REGION, key: run, value: observationId })
            .returning({ key: historyKv.key })
            .all();
        return { ...row, observationId };
      })
      .pipe(Effect.mapError(unavailable("Rehearsal region could not be committed")));
    return typeof result === "string" ? yield* refused("rehearsal.invalid", 409, result) : result;
  });

  const get = (run: string) =>
    read("Rehearsal lookup failed", (db) => Option.fromUndefinedOr(runOf(db, run)));

  const forBuild = (run: string) =>
    read("Rehearsal lookup failed", (db) => {
      const saved = storedRun(db, run);
      if (!saved) return Option.none<StoredRehearsal>();
      const pinned = readKv(db, NS_PIN, altKey(saved.run.alternative));
      return Option.some(pinned === saved.run.recipeSha256 ? saved : { ...saved, placement: null });
    });

  const trialElements = (run: string) =>
    read("Rehearsal lookup failed", (db) => Option.fromUndefinedOr(createdOf(db, run)));

  const ofRevision = (alternative: RehearsalAlternative) =>
    read("Rehearsal lookup failed", (db): RevisionRehearsals => {
      const head = altHead(alternative);
      const index = db
        .select({ key: historyKv.key, value: historyKv.value })
        .from(historyKv)
        .where(
          and(
            eq(historyKv.ns, NS_ALT),
            gt(historyKv.key, head),
            lt(historyKv.key, `${head.slice(0, -1)}\x01`),
          ),
        )
        .orderBy(desc(historyKv.key))
        .all()
        .map(({ key, value }) => {
          const run = runOf(db, value);
          return run && key === altHead(run.alternative) + padSeq(run.seq) ? run : null;
        });
      // Discard incompatible rows from history, but stop the search for the current
      // rehearsal at the first gap. Otherwise an older confirmation could take its place.
      const rehearsal = index.find((run) => !run || run.state === "confirmed") ?? null;
      const standing = rehearsal ?? index[0] ?? null;
      const runs = index.filter((run) => run !== null);
      const recipeSha256 = readKv(db, NS_PIN, altKey(alternative)) ?? null;
      return { alternative, recipeSha256, rehearsal, standing, runs };
    });

  const recordIncident = Effect.fn("RehearsalOutcomes.recordIncident")(function* (
    incident: RehearsalBindingIncidentRecord,
  ): Effect.fn.Return<RehearsalBindingIncident, Refused> {
    const fence = yield* authority.fence.pipe(Effect.mapError(unavailable("Authority fence")));
    if (!fence.open) return yield* refused("rehearsal.fenced", 409, fence.reason);
    const recordedMs = yield* Clock.currentTimeMillis;
    const valid = rehearsalBindingIncidentSchema.safeParse({ ...incident, recordedMs });
    if (!valid.success)
      return yield* refused("rehearsal.invalid", 400, `Rehearsal incident: ${valid.error.message}`);
    const result = yield* authority
      .tx("rehearsal.incident", (tx) => {
        const existing = incidentOf(tx, incident.run);
        if (existing)
          return sameIncident(incident, existing)
            ? { kind: "stored" as const, row: existing }
            : { kind: "conflict" as const };
        tx.insert(historyKv)
          .values({ ns: NS_INCIDENT, key: incident.run, value: JSON.stringify(valid.data) })
          .returning({ key: historyKv.key })
          .all();
        moved(tx, [feedDep.document(valid.data.document)], recordedMs);
        return { kind: "stored" as const, row: valid.data };
      })
      .pipe(Effect.mapError(unavailable("Rehearsal incident could not be committed")));
    if (result.kind === "conflict")
      return yield* refused(
        "rehearsal.conflict",
        409,
        `Rehearsal incident ${incident.run} is already recorded with another contradiction.`,
      );
    return result.row;
  });

  const getIncident = (run: string) =>
    read("Rehearsal incident lookup failed", (db) => Option.fromUndefinedOr(incidentOf(db, run)));

  const incidentsOf = (alternative: RehearsalAlternative) =>
    read(
      "Rehearsal incident lookup failed",
      (db): ReadonlyArray<RehearsalBindingIncident> =>
        db
          .select({ value: historyKv.value })
          .from(historyKv)
          .where(eq(historyKv.ns, NS_INCIDENT))
          .all()
          .map(({ value }) => rehearsalBindingIncidentSchema.parse(JSON.parse(value)))
          .filter(
            (row) =>
              row.alternative.id === alternative.id &&
              row.alternative.revision === alternative.revision,
          )
          .sort((a, b) => b.recordedMs - a.recordedMs),
    );

  return RehearsalOutcomes.of({
    record,
    attachRegion,
    get,
    forBuild,
    trialElements,
    ofRevision,
    recordIncident,
    getIncident,
    incidentsOf,
  });
});

/** `RehearsalOutcomes` over `AuthorityDb`, binding regions through `SpaceObservations`. */
export const rehearsalOutcomesLayer: Layer.Layer<
  RehearsalOutcomes,
  never,
  AuthorityDb | FactClock | SpaceObservations
> = Layer.effect(RehearsalOutcomes, makeRehearsalOutcomes);
