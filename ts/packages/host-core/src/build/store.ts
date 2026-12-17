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

const RECORD = "build_receipt";
const INDEX = "build_receipt_doc";
const SEQUENCE = "build_receipt_seq";
type Alternative = NonNullable<BuildReceipt["alternative"]>;
export type BuildRecord = Omit<BuildReceipt, "seq" | "recordedMs">;

export class BuildReceipts extends Context.Service<
  BuildReceipts,
  {
    readonly record: (input: BuildRecord) => Effect.Effect<BuildReceipt, Refused>;
    readonly get: (id: string) => Effect.Effect<Option.Option<BuildReceipt>, Refused>;
    readonly list: (document: DocumentKey) => Effect.Effect<BuildReceipt[], Refused>;
    readonly ofAlternative: (alternative: Alternative) => Effect.Effect<BuildReceipt[], Refused>;
  }
>()("pe/BuildReceipts") {}

// Verify native postconditions at the persistence boundary. Only Revit performs the checks
// and rollback. A contradictory report cannot become evidence of either success or restoration.
function violation(r: BuildRecord): string | null {
  if ((r.rehearsalComparison?.rehearsalRunId ?? null) !== r.rehearsalRunId)
    return "Comparison does not identify the selected rehearsal";
  if (r.residueCount !== 0 || r.placedElementIds.length !== r.placedUniqueIds.length)
    return "Build left residue or reported unpaired element identities";
  if (r.state === "refused") {
    if (
      r.kept ||
      r.replaceable ||
      r.placedElementIds.length ||
      r.failureKind === "none" ||
      !r.reason?.trim()
    )
      return "Refusal must explain a clean rollback with no placement";
    if (
      r.mode === "manual" &&
      r.action === "convert" &&
      !r.draftRetained &&
      ["collision", "unresolved-check", "joint-failure", "terminal-loop"].includes(r.failureKind)
    )
      return "Manual conversion lost the editable draft";
    return null;
  }
  const check = r.targetRecheck;
  if (
    !check.passed ||
    !check.documentMatched ||
    check.documentKey !== r.document ||
    r.failureKind !== "none"
  )
    return "Placement did not pass the live document recheck";
  if (r.state === "drafted")
    return r.action === "solve" &&
      r.draftRetained &&
      !r.kept &&
      !r.replaceable &&
      !r.placedElementIds.length
      ? null
      : "Solve must retain an unconverted draft";
  if (!r.jointsVerified || !r.clearanceVerified || !r.placedElementIds.length || r.draftRetained)
    return "Placement requires verified joints, clearance and converted members";
  if (r.state === "converted")
    return r.action === "convert" && r.mode === "manual" && !r.kept && r.replaceable
      ? null
      : "Manual conversion must stay replaceable until Keep";
  return (r.action === "keep" || (r.action === "convert" && r.mode === "automatic")) &&
    r.kept &&
    !r.replaceable
    ? null
    : "Only Keep or automatic conversion may keep a placement";
}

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
    const record = Effect.fn("BuildReceipts.record")(function* (input: BuildRecord) {
      const fence = yield* db.fence.pipe(Effect.mapError(unavailable));
      if (!fence.open)
        return yield* new Refused({ problem: "build.fenced", status: 409, message: fence.reason });
      const trial = notReality(input);
      if (trial) return yield* trial;
      const parsed = buildReceiptSchema.safeParse({
        ...input,
        seq: 1,
        recordedMs: yield* Clock.currentTimeMillis,
      });
      if (!parsed.success) return yield* invalid(parsed.error.message);
      const issue = violation(parsed.data);
      if (issue) return yield* invalid(issue);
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
