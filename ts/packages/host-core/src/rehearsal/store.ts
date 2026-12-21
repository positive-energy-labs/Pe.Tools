import { sameOpenFence } from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { z } from "zod";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { between, insert, revKey, upsert } from "../history/alternative-rows.ts";
import { canonicalJson, sameJson } from "../journal/json.ts";
import { AuthorityDb, type CoreDb } from "../ports.ts";
import { makeMovedFacts } from "../reads/reading-facts.ts";
import { Refused } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { readKv, SpaceObservations } from "../space/observations.ts";
import {
  decodeRun,
  rehearsalSha256Schema,
  type RehearsalAlternative,
  type RehearsalRun,
} from "./outcome.ts";

const ns = "rehearsal_run";
type RecordInput = Omit<RehearsalRun, "seq" | "recordedMs" | "observationId">;
type Revision = {
  recipeSha256: string | null;
  rehearsal: RehearsalRun | null;
  standing: RehearsalRun | null;
  runs: RehearsalRun[];
};
export class RehearsalOutcomes extends Context.Service<
  RehearsalOutcomes,
  {
    record: (row: RecordInput) => Effect.Effect<RehearsalRun, Refused>;
    attachRegion: (run: string, observationId: string) => Effect.Effect<RehearsalRun, Refused>;
    get: (run: string) => Effect.Effect<Option.Option<RehearsalRun>, Refused>;
    ofRevision: (alternative: RehearsalAlternative) => Effect.Effect<Revision, Refused>;
  }
>()("pe/RehearsalOutcomes") {}

const refused = (problem: string, message: string, status = 409) =>
  new Refused({ problem, message, status });
const unavailable = () => refused("rehearsal.unavailable", "Rehearsal storage unavailable.", 503);

// kv has no rowid. Order within a revision by insertion, never by wall time. One index entry
// also binds the build input and carries the first recipe that actually opened a group.
const revision = (a: RehearsalAlternative) => `${a.id}/${a.revision}`;
const design = (r: RecordInput) =>
  sha256Hex(
    canonicalJson([
      r.document,
      r.openingFence,
      r.alternative,
      r.recipeSha256,
      r.placement,
      r.placementDraft,
    ]),
  );
const reference = z.object({
  run: z.uuid(),
  recipeSha256: rehearsalSha256Schema.nullable(),
  design: rehearsalSha256Schema,
});
const entry = (value: string) => reference.parse(JSON.parse(value));
const load = (db: CoreDb, id: string, known?: z.infer<typeof reference>) => {
  const raw = readKv(db, ns, id);
  const row = raw && decodeRun(raw, id);
  if (!row) return null;
  const ref = known ?? entry(readKv(db, ns, revKey(revision(row.alternative), row.seq)) ?? "null");
  if (ref.run !== id) return null;
  if (
    row.state === "confirmed" &&
    (ref.recipeSha256 !== row.recipeSha256 || ref.design !== design(row))
  )
    row.placement = null;
  return row;
};

export const rehearsalOutcomesLayer = Layer.effect(
  RehearsalOutcomes,
  Effect.gen(function* () {
    const db = yield* AuthorityDb;
    const observations = yield* SpaceObservations;
    const moved = yield* makeMovedFacts;
    const writable = Effect.gen(function* () {
      const fence = yield* db.fence.pipe(Effect.mapError(unavailable));
      if (!fence.open) return yield* refused("rehearsal.fenced", fence.reason);
      return yield* Clock.currentTimeMillis;
    });
    const record = Effect.fn("Rehearsal.record")(function* (input: RecordInput) {
      const recordedMs = yield* writable;
      const result = yield* db
        .tx("rehearsal.record", (tx) => {
          const key = revision(input.alternative);
          const refs = between(tx, ns, key);
          const last = refs.at(-1);
          const pinned = last ? entry(last.value).recipeSha256 : null;
          const mismatch = pinned && pinned !== input.recipeSha256;
          const reason = `Alternative ${input.alternative.id} revision ${input.alternative.revision} is pinned to another recipe. Edit the alternative to change recipes.`;
          const kept =
            mismatch && input.state === "confirmed"
              ? { ...input, state: "refused" as const, reason }
              : input;
          const prior = load(tx, input.run);
          const seq = refs.length + 1;
          const row = prior ?? { ...kept, seq, recordedMs, observationId: null };
          if (prior) {
            const { seq: _seq, recordedMs: _at, observationId: _id, ...previous } = prior;
            if (!sameJson(previous, kept))
              return refused(
                "rehearsal.conflict",
                `Rehearsal ${row.run} already records another outcome.`,
              );
          } else {
            const value = JSON.stringify(row);
            if (!decodeRun(value, row.run))
              return refused("rehearsal.invalid", "Invalid rehearsal outcome.", 400);
            const recipeSha256 = pinned ?? (row.restoration.opened ? row.recipeSha256 : null);
            insert(tx, ns, row.run, value);
            insert(tx, ns, revKey(key, seq), { run: row.run, recipeSha256, design: design(row) });
            moved(tx, [feedDep.document(row.document)], recordedMs);
          }
          return mismatch
            ? refused(
                "rehearsal.recipe-mismatch",
                `${reason} Run ${row.run} is kept as ${row.state}.`,
              )
            : row;
        })
        .pipe(Effect.mapError(unavailable));
      if (result instanceof Refused) return yield* result;
      return result;
    });

    const attachRegion = Effect.fn("Rehearsal.attachRegion")(function* (
      run: string,
      observationId: string,
    ) {
      const now = yield* writable;
      const found = yield* observations.getById(observationId);
      if (Option.isNone(found))
        return yield* refused("rehearsal.invalid", "Region must be stored before attachment.");
      const { origin, document, host } = found.value;
      const result = yield* db
        .tx("rehearsal.region", (tx) => {
          const row = load(tx, run);
          if (
            !row ||
            row.state !== "confirmed" ||
            origin.kind !== "rehearsal" ||
            origin.run !== run ||
            origin.recipeSha256 !== row.recipeSha256 ||
            !sameJson(origin.inputs, row.inputs) ||
            document !== row.document ||
            !sameOpenFence(host.fence, row.openingFence) ||
            (row.observationId !== null && row.observationId !== observationId)
          )
            return null;
          if (row.observationId === null) {
            row.observationId = observationId;
            upsert(tx, ns, run, row);
            moved(tx, [feedDep.document(row.document)], now);
          }
          return row;
        })
        .pipe(Effect.mapError(unavailable));
      if (!result)
        return yield* refused(
          "rehearsal.invalid",
          `Cannot attach that region to rehearsal ${run}.`,
        );
      return result;
    });
    return RehearsalOutcomes.of({
      record,
      attachRegion,
      get: (run) =>
        db.read((tx) => Option.fromNullishOr(load(tx, run))).pipe(Effect.mapError(unavailable)),
      ofRevision: (a) =>
        db
          .read((tx) => {
            const key = revision(a);
            const refs = between(tx, ns, key).map(({ value }) => entry(value));
            const rows = refs
              .map((ref, i) => {
                const row = load(tx, ref.run, ref);
                return row && revision(row.alternative) === key && row.seq === i + 1 ? row : null;
              })
              .reverse();
            // An unreadable newer row must not silently promote an older confirmation.
            const rehearsal = rows.find((row) => !row || row.state === "confirmed") ?? null;
            return {
              recipeSha256: refs.at(-1)?.recipeSha256 ?? null,
              rehearsal,
              standing: rehearsal ?? rows[0] ?? null,
              runs: rows.filter((r) => r !== null),
            };
          })
          .pipe(Effect.mapError(unavailable)),
    });
  }),
);
