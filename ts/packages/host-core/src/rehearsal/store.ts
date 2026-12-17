/**
 * `RehearsalOutcomes` (ADR 0075, J9): what native rehearsals learned, durable in pe.db `kv`.
 *
 * - One row per run id (the primary key refuses a second, different row for one run); an index per
 *   alternative revision in record order; one trial index of every identity a rehearsal minted.
 * - Bytes before references: a row names its region capture only once that capture is stored, with
 *   `origin: rehearsal` of this exact run and recipe. `SpaceObservations` never indexes it for real
 *   lookups, so observed reality cannot reach it by basis, model state or point.
 * - An alternative revision's recipe is pinned by its first recorded run (native's digest of the
 *   recipe it ran); a run of another recipe on that revision is refused `rehearsal.recipe-mismatch`.
 *   The revision's rehearsal is its newest `confirmed` run; older runs and incidents stay readable
 *   as history, never as the answer. An edited recipe is a new revision with its own runs.
 * - The trial index is the one write bar: `trialNamedIn` runs inside the journal's admission
 *   transaction, so no write or act naming a rehearsal-created UniqueId or a rehearsal observation
 *   ID is ever admitted (`rehearsal.not-reality`), across restarts.
 *
 * Portable: no Node module.
 */
import { canonicalRouteInput } from "@pe/host-contracts/agent";
import { and, desc, eq, gt, inArray, lt } from "drizzle-orm";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { historyKv } from "../history/schema.ts";
import { padSeq } from "../history/answer-timeline.ts";
import { AuthorityDb, type CoreDb, type Sync } from "../ports.ts";
import { Refused } from "../services.ts";
import { readKv, SpaceObservations } from "../space/observations.ts";
import { rehearsalRunSchema, type RehearsalAlternative, type RehearsalRun } from "./outcome.ts";

const NS_RUN = "rehearsal_run";
const NS_ALT = "rehearsal_alt";
const NS_TRIAL = "rehearsal_trial";
const NS_SEQ = "rehearsal_seq";
const NS_PIN = "rehearsal_pin";
const SEQ_KEY = "record";

/** A run as recorded, before the store stamps its order. */
export type RehearsalRecord = Omit<RehearsalRun, "seq" | "recordedMs">;

/** Every run of one alternative revision, newest first, and the one that answers for it. */
export interface RevisionRehearsals {
  readonly alternative: RehearsalAlternative;
  /** The revision's pinned recipe; null before any run of it was kept. */
  readonly recipeSha256: string | null;
  /** The newest `confirmed` run of this revision; null when none has earned it. */
  readonly rehearsal: RehearsalRun | null;
  readonly runs: ReadonlyArray<RehearsalRun>;
}

export class RehearsalOutcomes extends Context.Service<
  RehearsalOutcomes,
  {
    /** Durable once returned; an identical re-record answers the stored row, never a second one. */
    readonly record: (run: RehearsalRecord) => Effect.Effect<RehearsalRun, Refused>;
    readonly get: (run: string) => Effect.Effect<Option.Option<RehearsalRun>, Refused>;
    readonly ofRevision: (
      alternative: RehearsalAlternative,
    ) => Effect.Effect<RevisionRehearsals, Refused>;
  }
>()("pe/RehearsalOutcomes") {}

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const unavailable = (message: string) => () => refused("rehearsal.unavailable", 503, message);

const altKey = (alternative: RehearsalAlternative) =>
  `${alternative.id}\0${padSeq(alternative.revision)}`;
const altHead = (alternative: RehearsalAlternative) => `${altKey(alternative)}\0`;
/** The revision's recipe and the message refusing another, shared by the pre-check and the tx. */
export const recipeConflict = (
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
const runOf = (db: CoreDb, run: string) => {
  const value = readKv(db, NS_RUN, run);
  return value === undefined ? undefined : rehearsalRunSchema.parse(JSON.parse(value));
};
/** What a row claims, apart from when the store took it. */
const sameRecord = (a: RehearsalRecord, b: RehearsalRun) => {
  const { seq: _, recordedMs: __, ...stored } = b;
  return canonicalRouteInput(a) === canonicalRouteInput(stored);
};

/** Strings of a write's input or prepared value, split into identity-shaped tokens. */
const TOKEN = /[A-Za-z0-9][A-Za-z0-9-]{15,}/g;
const tokensOf = (values: ReadonlyArray<unknown>) => {
  const found = new Set<string>();
  const stack: unknown[] = [...values];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === "string") for (const t of value.match(TOKEN) ?? []) found.add(t);
    else if (Array.isArray(value)) stack.push(...value);
    else if (value && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        stack.push(inner);
        for (const t of key.match(TOKEN) ?? []) found.add(t);
      }
    }
  }
  return [...found];
};

/**
 * The trial identity a write names, if any: a UniqueId a rehearsal created or a rehearsal region's
 * observation ID, anywhere in its input or prepared value (embedded keys included). Synchronous, for
 * the journal's admission transaction; null when the write names only reality.
 */
export const trialNamedIn = (
  tx: CoreDb,
  values: ReadonlyArray<unknown>,
): { readonly token: string; readonly run: string } | null => {
  const tokens = tokensOf(values);
  for (let i = 0; i < tokens.length; i += 500) {
    const hit = tx
      .select({ key: historyKv.key, value: historyKv.value })
      .from(historyKv)
      .where(and(eq(historyKv.ns, NS_TRIAL), inArray(historyKv.key, tokens.slice(i, i + 500))))
      .get();
    if (hit) return { token: hit.key, run: hit.value };
  }
  return null;
};

/** The journal's refusal for a write that names a trial identity. */
export const notReality = (named: { readonly token: string; readonly run: string }) =>
  refused(
    "rehearsal.not-reality",
    409,
    `'${named.token}' was created or observed by rehearsal ${named.run}; rehearsal identities never address real writes.`,
  );

export const makeRehearsalOutcomes = Effect.gen(function* () {
  const authority = yield* AuthorityDb;
  const observations = yield* SpaceObservations;

  const read = <A>(label: string, f: (db: CoreDb) => Sync<A>) =>
    authority.read(f).pipe(Effect.mapError(unavailable(label)));

  const record = Effect.fn("RehearsalOutcomes.record")(function* (
    run: RehearsalRecord,
  ): Effect.fn.Return<RehearsalRun, Refused> {
    const fence = yield* authority.fence.pipe(Effect.mapError(unavailable("Authority fence")));
    if (!fence.open) return yield* refused("rehearsal.fenced", 409, fence.reason);
    // Bytes before references: the region is stored, and is this run's own trial evidence.
    if (run.observationId !== null) {
      const found = yield* observations.getById(run.observationId);
      if (Option.isNone(found))
        return yield* refused(
          "rehearsal.invalid",
          409,
          `Region capture ${run.observationId} is not stored; publish it before naming it.`,
        );
      const { origin, document } = found.value;
      if (
        origin.kind !== "rehearsal" ||
        origin.run !== run.run ||
        origin.recipeSha256 !== run.recipeSha256 ||
        document !== run.document
      )
        return yield* refused(
          "rehearsal.invalid",
          409,
          `Region capture ${run.observationId} is not rehearsal ${run.run}'s evidence of its document and recipe.`,
        );
    }
    const recordedMs = yield* Clock.currentTimeMillis;
    const valid = rehearsalRunSchema.safeParse({ ...run, seq: 1, recordedMs });
    if (!valid.success)
      return yield* refused(
        "rehearsal.invalid",
        400,
        `Rehearsal ${run.run}: ${valid.error.message}`,
      );
    const result = yield* authority
      .tx("rehearsal.record", (tx) => {
        const existing = runOf(tx, run.run);
        if (existing)
          return sameRecord(run, existing)
            ? { kind: "stored" as const, row: existing }
            : { kind: "conflict" as const };
        const pinned = readKv(tx, NS_PIN, altKey(run.alternative)) ?? null;
        const mismatch = recipeConflict(pinned, run);
        if (mismatch) return { kind: "mismatch" as const, refusal: mismatch };
        const seq = Number(readKv(tx, NS_SEQ, SEQ_KEY) ?? 0) + 1;
        const row: RehearsalRun = { ...valid.data, seq };
        const trial = [...run.createdUniqueIds, ...(run.observationId ? [run.observationId] : [])];
        tx.insert(historyKv)
          .values([
            { ns: NS_RUN, key: run.run, value: JSON.stringify(row) },
            { ns: NS_ALT, key: `${altHead(run.alternative)}${padSeq(seq)}`, value: run.run },
            ...(pinned === null
              ? [{ ns: NS_PIN, key: altKey(run.alternative), value: run.recipeSha256 }]
              : []),
          ])
          .returning({ key: historyKv.key })
          .all();
        // The first run to mint an identity names it; a later one adds nothing the bar needs.
        if (trial.length > 0)
          tx.insert(historyKv)
            .values([...new Set(trial)].map((key) => ({ ns: NS_TRIAL, key, value: run.run })))
            .onConflictDoNothing()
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
        return { kind: "stored" as const, row };
      })
      .pipe(Effect.mapError(unavailable("Rehearsal outcome could not be committed")));
    if (result.kind === "mismatch") return yield* result.refusal;
    if (result.kind === "conflict")
      return yield* refused(
        "rehearsal.conflict",
        409,
        `Rehearsal ${run.run} is already recorded with another outcome.`,
      );
    return result.row;
  });

  const get = (run: string) =>
    read("Rehearsal lookup failed", (db) => Option.fromUndefinedOr(runOf(db, run)));

  const ofRevision = (alternative: RehearsalAlternative) =>
    read("Rehearsal lookup failed", (db): RevisionRehearsals => {
      const head = altHead(alternative);
      const runs = db
        .select({ value: historyKv.value })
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
        .flatMap(({ value }) => {
          const row = runOf(db, value);
          return row ? [row] : [];
        });
      const recipeSha256 = readKv(db, NS_PIN, altKey(alternative)) ?? null;
      const rehearsal = runs.find((r) => r.state === "confirmed") ?? null;
      return { alternative, recipeSha256, rehearsal, runs };
    });

  return RehearsalOutcomes.of({ record, get, ofRevision });
});

/** `RehearsalOutcomes` over `AuthorityDb`, binding regions through `SpaceObservations`. */
export const rehearsalOutcomesLayer: Layer.Layer<
  RehearsalOutcomes,
  never,
  AuthorityDb | SpaceObservations
> = Layer.effect(RehearsalOutcomes, makeRehearsalOutcomes);
