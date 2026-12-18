import {
  buildReceiptSchema,
  documentKeySchema,
  placementIntentJsonSchema,
  type BuildReceipt,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { and, desc, eq, gt, lt } from "drizzle-orm";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { z } from "zod";
import { padSeq } from "../history/answer-timeline.ts";
import { historyKv } from "../history/schema.ts";
import { sameJson } from "../journal/json.ts";
import { AuthorityDb, type CoreDb } from "../ports.ts";
import { notReality } from "../rehearsal/trial.ts";
import { Refused } from "../services.ts";
import { readKv } from "../space/observations.ts";
import { judgeBuild, type BuildAttempt } from "./receipt.ts";

const RECORD = "build_receipt";
const RECIPE = "build_rehearsed_recipe";
const INDEX = "build_receipt_doc";
const SEQUENCE = "build_receipt_seq";
type Alternative = NonNullable<BuildReceipt["alternative"]>;

/** The placement recipe a rehearsal ran, as the host sent it. Rehearsal rows keep only Revit's
 * digest of it; a build that cites the run builds exactly this. */
export const rehearsedRecipeSchema = z.strictObject({
  run: z.uuid(),
  document: documentKeySchema,
  recipeSha256: z.string().regex(/^[0-9a-f]{64}$/),
  placement: z.strictObject({
    level: z.string().trim().min(1),
    intentJson: placementIntentJsonSchema.nullable(),
    convertDraft: z.boolean(),
  }),
});
export type RehearsedRecipe = z.infer<typeof rehearsedRecipeSchema>;

export class BuildReceipts extends Context.Service<
  BuildReceipts,
  {
    /** Judge one native attempt (`judgeBuild`) and keep what it earned: a receipt or an incident. */
    readonly record: (attempt: BuildAttempt) => Effect.Effect<BuildReceipt, Refused>;
    readonly get: (id: string) => Effect.Effect<Option.Option<BuildReceipt>, Refused>;
    readonly list: (document: DocumentKey) => Effect.Effect<BuildReceipt[], Refused>;
    readonly ofAlternative: (alternative: Alternative) => Effect.Effect<BuildReceipt[], Refused>;
    /** Keep the recipe a rehearsal ran; immutable per run. */
    readonly rememberRecipe: (recipe: RehearsedRecipe) => Effect.Effect<void, Refused>;
    readonly recipe: (run: string) => Effect.Effect<Option.Option<RehearsedRecipe>, Refused>;
  }
>()("pe/BuildReceipts") {}

const load = (db: CoreDb, id: string) => {
  const value = readKv(db, RECORD, id);
  return value === undefined ? undefined : buildReceiptSchema.parse(JSON.parse(value));
};
const byRevision = ({ id, revision }: Alternative) => JSON.stringify([id, revision]);
const unavailable = () =>
  new Refused({
    problem: "build.unavailable",
    status: 503,
    message: "Build receipt storage is unavailable.",
  });
const invalid = (message: string) =>
  new Refused({ problem: "build.invalid", status: 409, message });

export const buildReceiptsLayer = Layer.effect(
  BuildReceipts,
  Effect.gen(function* () {
    const db = yield* AuthorityDb;
    const record = Effect.fn("BuildReceipts.record")(function* (attempt: BuildAttempt) {
      const fence = yield* db.fence.pipe(Effect.mapError(unavailable));
      if (!fence.open)
        return yield* new Refused({ problem: "build.fenced", status: 409, message: fence.reason });
      const trial = notReality(attempt);
      if (trial) return yield* trial;
      const parsed = buildReceiptSchema.safeParse({
        ...judgeBuild(attempt),
        seq: 1,
        recordedMs: yield* Clock.currentTimeMillis,
      });
      if (!parsed.success) return yield* invalid(parsed.error.message);
      const { receiptId, document, alternative } = parsed.data;
      const stored = yield* db
        .tx("build.record", (tx) => {
          const prior = load(tx, receiptId);
          // Provenance, including observationId, is immutable. Only the store supplies order and time.
          if (prior)
            return sameJson(prior, { ...parsed.data, seq: prior.seq, recordedMs: prior.recordedMs })
              ? prior
              : null;
          const seq = Number(readKv(tx, SEQUENCE, "record") ?? 0) + 1;
          const row = { ...parsed.data, seq };
          // JSON strings and [id, revision] tuples occupy disjoint ranges of the same index.
          const heads = [
            JSON.stringify(document),
            ...(alternative ? [byRevision(alternative)] : []),
          ];
          tx.insert(historyKv)
            .values([
              { ns: RECORD, key: receiptId, value: JSON.stringify(row) },
              ...heads.map((head) => ({
                ns: INDEX,
                key: `${head}|${padSeq(seq)}`,
                value: receiptId,
              })),
            ])
            .returning({ key: historyKv.key })
            .all();
          tx.insert(historyKv)
            .values({ ns: SEQUENCE, key: "record", value: String(seq) })
            .onConflictDoUpdate({
              target: [historyKv.ns, historyKv.key],
              set: { value: String(seq) },
            })
            .returning({ key: historyKv.key })
            .all();
          return row;
        })
        .pipe(Effect.mapError(unavailable));
      if (!stored)
        return yield* new Refused({
          problem: "build.conflict",
          status: 409,
          message: "This build receipt already records another outcome.",
        });
      return stored;
    });
    const indexed = (head: string) =>
      db
        .read((tx) =>
          tx
            .select({ value: historyKv.value })
            .from(historyKv)
            .where(
              and(
                eq(historyKv.ns, INDEX),
                gt(historyKv.key, head + "|"),
                lt(historyKv.key, head + "}"),
              ),
            )
            .orderBy(desc(historyKv.key))
            .all()
            .map(({ value }) => {
              const row = load(tx, value);
              if (!row) throw Error("Missing indexed build receipt");
              return row;
            }),
        )
        .pipe(Effect.mapError(unavailable));
    const rememberRecipe = Effect.fn("BuildReceipts.rememberRecipe")(function* (
      recipe: RehearsedRecipe,
    ) {
      const row = rehearsedRecipeSchema.parse(recipe);
      const kept = yield* db
        .tx("build.recipe", (tx) => {
          const prior = readKv(tx, RECIPE, row.run);
          if (prior !== undefined) return sameJson(JSON.parse(prior), row);
          tx.insert(historyKv)
            .values({ ns: RECIPE, key: row.run, value: JSON.stringify(row) })
            .returning({ key: historyKv.key })
            .all();
          return true;
        })
        .pipe(Effect.mapError(unavailable));
      if (!kept)
        return yield* new Refused({
          problem: "build.conflict",
          status: 409,
          message: `Rehearsal ${row.run} already ran another placement recipe.`,
        });
    });
    return BuildReceipts.of({
      rememberRecipe,
      recipe: (run) =>
        db
          .read((tx) =>
            Option.fromUndefinedOr(readKv(tx, RECIPE, run)).pipe(
              Option.map((value) => rehearsedRecipeSchema.parse(JSON.parse(value))),
            ),
          )
          .pipe(Effect.mapError(unavailable)),
      record,
      get: (id) =>
        db.read((tx) => Option.fromUndefinedOr(load(tx, id))).pipe(Effect.mapError(unavailable)),
      list: (document) => indexed(JSON.stringify(document)),
      ofAlternative: (alternative) => indexed(byRevision(alternative)),
    });
  }),
);
