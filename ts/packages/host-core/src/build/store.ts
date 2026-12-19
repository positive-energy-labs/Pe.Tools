import { buildReceiptSchema, type BuildReceipt, type DocumentKey } from "@pe/host-contracts/agent";
import { and, desc, eq, gt, lt } from "drizzle-orm";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { padSeq } from "../history/answer-timeline.ts";
import { historyKv } from "../history/schema.ts";
import { sameJson } from "../journal/json.ts";
import { AuthorityDb, type CoreDb } from "../ports.ts";
import { notReality } from "../rehearsal/trial.ts";
import { Refused } from "../services.ts";
import { readKv } from "../space/observations.ts";
import { judgeBuild, type BuildAttempt } from "./receipt.ts";

const RECORD = "build_receipt";
const INDEX = "build_receipt_doc";
const SEQUENCE = "build_receipt_seq";
type Alternative = NonNullable<BuildReceipt["alternative"]>;

export class BuildReceipts extends Context.Service<
  BuildReceipts,
  {
    /** Judge one native attempt (`judgeBuild`) and keep what it earned: a receipt or an incident. */
    readonly record: (attempt: BuildAttempt) => Effect.Effect<BuildReceipt, Refused>;
    readonly get: (id: string) => Effect.Effect<Option.Option<BuildReceipt>, Refused>;
    readonly list: (document: DocumentKey) => Effect.Effect<BuildReceipt[], Refused>;
    readonly ofAlternative: (alternative: Alternative) => Effect.Effect<BuildReceipt[], Refused>;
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
    return BuildReceipts.of({
      record,
      get: (id) =>
        db.read((tx) => Option.fromUndefinedOr(load(tx, id))).pipe(Effect.mapError(unavailable)),
      list: (document) => indexed(JSON.stringify(document)),
      ofAlternative: (alternative) => indexed(byRevision(alternative)),
    });
  }),
);
