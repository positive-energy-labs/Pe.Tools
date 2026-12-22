/**
 * Homes, Settings and logical paths (ADR 0072 seam 5; MAP slice `w2-homes-and-settings`).
 *
 * Every person-authored home file moves through `HomesService`, by logical address only. One write
 * is: prior and next bytes into `BlobStore` (durable), the `home_write` row (`pending`), the file
 * (`ContentStore`, compare-and-swap on the bytes this write read), then `applied`. A failed file
 * step deletes its row. Undo and the Timeline key on the row's integer `seq`, never on a content
 * hash, so `A -> B -> A` stays three writes. An undo is its own later write (`undo_of_seq`) that
 * marks the write it restores (`undone_by_seq`).
 */
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { Cause, Context, Clock, Effect, Exit, Layer, Option, References } from "effect";
import {
  callerSchema,
  SETTING_TIERS,
  type Caller,
  type DocumentKey,
  type FeedDep,
} from "@pe/host-contracts/agent";
import { HOME_SETTINGS_FILE } from "@pe/host-contracts/agent/route-state";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { workAuthor } from "../identity.ts";
import { FactClock } from "../reads/fact-clock.ts";
import { insertReadingFacts } from "../reads/reading-facts.ts";
import {
  AuthorityDb,
  BlobStore,
  ContentStore,
  type BlobError,
  type ContentAddress,
  type ContentError,
  type CoreDb,
  type DbError,
  type HomeRef,
  type HomeTier,
  type Sha256,
  type Sync,
  type Writer,
} from "../ports.ts";
import {
  FeedDeps,
  HomeRead,
  HomesService,
  Refused,
  RevitFleet,
  RunRegistry,
  type HomeEdit,
  type HomeWrite,
  type SettingTier,
} from "../services.ts";
import { homeWrite } from "./schema.ts";

export { homeWrite } from "./schema.ts";

/* ── Addresses and refusals ───────────────────────────────────────────────────────────────── */

/** The `home_write` CHECK, spelled for a refusal before the database sees it. */
export const isLogicalRelPath = (relPath: string): boolean =>
  relPath.length > 0 &&
  !relPath.includes("\\") &&
  !relPath.includes("\0") &&
  !/^[A-Za-z]:/.test(relPath) &&
  relPath === relPath.normalize("NFC") &&
  relPath.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");

const describe = (at: ContentAddress) => `${at.relPath} (${at.tier})`;
const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

const fromContent =
  (at: ContentAddress | null) =>
  (error: ContentError): Refused => {
    const what = at ? describe(at) : "the home";
    switch (error.code) {
      case "conflict":
        return refused(
          "home.conflict",
          409,
          `${what} changed since it was read. Nothing was written.`,
        );
      case "home-unavailable":
        return refused("home.unavailable", 503, `${what}: its home is not available.`);
      case "invalid-path":
        return refused("home.invalid-path", 422, `${what} is not a path inside a home.`);
      case "denied":
        return refused("home.denied", 403, `${what}: the home refused access.`);
      case "io":
        return refused("home.io", 500, `${what} could not be read or written.`);
    }
  };
const fromBlob = (error: BlobError): Refused =>
  error.code === "corrupt"
    ? refused("home.blob-corrupt", 500, `Stored bytes ${error.sha256 ?? ""} are damaged.`)
    : refused("home.blob-unavailable", 503, "The blob store is unavailable.");
const fromDb = (error: DbError): Refused =>
  refused("home.db", error.code === "busy" ? 503 : 500, `pe.db ${error.label}: ${error.code}.`);

/* ── Rows ─────────────────────────────────────────────────────────────────────────────────── */

const localSettingsAuthor = workAuthor({ kind: "human", via: "local" })!.key;

/** Revit's picker uses the desktop profile's terminal context. Its Undo lives in local Settings.
 * Only that profile's unqualified toolbar saves cross surfaces, in this direction alone.
 * Keep the original caller on each row, including when reopening an existing journal. */
export function isHomeUndoAuthor(
  { by, at, undoOfSeq }: { by: Caller; at: ContentAddress; undoOfSeq: number | null },
  author: string | null,
): boolean {
  if (!author) return false;
  if (workAuthor(by)?.key === author) return true;
  return (
    author === localSettingsAuthor &&
    undoOfSeq === null &&
    by.kind === "human" &&
    by.via === "cli" &&
    by.login === undefined &&
    by.device === undefined &&
    HOME_SETTINGS_FILE.exec(at.relPath)?.[1] === "toolbar" &&
    callerSchema.safeParse(by).success
  );
}

type Row = typeof homeWrite.$inferSelect;
const addressOf = (row: Row): ContentAddress => ({
  tier: row.tier as HomeTier,
  homeId: row.homeId,
  relPath: row.relPath,
});
const toWrite = (row: Row): HomeWrite => ({
  seq: row.seq,
  at: addressOf(row),
  sha256: row.sha256 as Sha256 | null,
  priorSha256: row.priorSha256 as Sha256 | null,
  atMs: row.atMs,
  undoneBySeq: row.undoneBySeq,
});
const sameAddress = (at: ContentAddress) =>
  and(
    eq(homeWrite.tier, at.tier),
    eq(homeWrite.homeId, at.homeId),
    eq(homeWrite.relPath, at.relPath),
  );
/** Every file under `under`; `relPath: ""` is the whole home. */
const underAddress = (under: ContentAddress) =>
  and(
    eq(homeWrite.tier, under.tier),
    eq(homeWrite.homeId, under.homeId),
    under.relPath === ""
      ? sql`1`
      : sql`(${homeWrite.relPath} = ${under.relPath} OR substr(${homeWrite.relPath}, 1, ${under.relPath.length + 1}) = ${`${under.relPath}/`})`,
  );
/* ── HomesService ─────────────────────────────────────────────────────────────────────────── */

/** What `applyOne` lands, and why. `undoOf` names the write a restore undoes. */
interface Landing {
  readonly edit: HomeEdit;
  readonly caller: Caller;
  /** False only for compensation: putting back what this same call just changed. */
  readonly admit: boolean;
  readonly undoOf: number | null;
}

/** A dep the clock can hold, or none: an adapter-minted id a dep cannot spell is one no read recorded. */
export const spelled = (spell: () => FeedDep): ReadonlyArray<FeedDep> => {
  try {
    return [spell()];
  } catch {
    return [];
  }
};

/**
 * What one content hint moves, matching what `HomeRead` records: the file, every directory that
 * lists it, and the home root. A whole-home hint (`relPath: ""`) moves the home root only: the
 * clock matches deps exactly, so a read of one file under that home is not fenced by it.
 */
export const contentDeps = (at: ContentAddress): ReadonlyArray<FeedDep> => {
  const { homeId, relPath } = at;
  const setting = settingFileDep(at);
  const segments = relPath.split("/").filter((segment) => segment !== "");
  const paths = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  return [
    ...(setting ? [setting] : []),
    ...paths.flatMap((path) => spelled(() => feedDep.file(homeId, path))),
    ...spelled(() => feedDep.home(homeId)),
  ];
};

/** The home journal publishes its own writes. Adapters only announce out-of-band changes. */
export const JournaledHomeWrite = Context.Reference<boolean>("pe/JournaledHomeWrite", {
  defaultValue: () => false,
});

const makeHomesService = Effect.gen(function* () {
  const db = yield* AuthorityDb;
  const blobs = yield* BlobStore;
  const content = yield* ContentStore;
  const runs = yield* RunRegistry;
  const factClock = Option.getOrUndefined(yield* Effect.serviceOption(FactClock));
  /** Rows this instance recorded and has not settled; recovery never touches them. */
  const inflight = new Set<number>();

  const tx = <A>(label: string, f: (tx: CoreDb) => Sync<A>) =>
    db.tx(label, f).pipe(Effect.mapError(fromDb));
  const read = <A>(f: (db: CoreDb) => Sync<A>) => db.read(f).pipe(Effect.mapError(fromDb));

  // Only the transaction that changes pending to applied can stamp the write, including recovery.
  const markApplied = (seq: number) =>
    tx("home-write-applied", (t) => {
      const row = t
        .update(homeWrite)
        .set({ state: "applied" })
        .where(and(eq(homeWrite.seq, seq), eq(homeWrite.state, "pending")))
        .returning()
        .get();
      const facts = row
        ? insertReadingFacts(t, [...contentDeps(addressOf(row)), feedDep.shell], row.atMs)
        : [];
      return { row, facts };
    }).pipe(
      Effect.map(({ row, facts }) => {
        for (const fact of facts) factClock?.commitSync(fact.dep, fact.seq);
        return row;
      }),
    );

  const applyOne = ({ edit, caller, admit, undoOf }: Landing) =>
    Effect.gen(function* () {
      const { at } = edit;
      if (!isLogicalRelPath(at.relPath))
        return yield* refused(
          "home.invalid-path",
          422,
          `${at.relPath} is not a path inside a home.`,
        );
      const publicHomeId = at.tier === "project" ? content.projectPublicId(at.homeId) : null;
      if (at.tier === "project" && !publicHomeId)
        return yield* refused("home.unavailable", 409, "The project home is no longer available.");
      const current = yield* content.read(at).pipe(Effect.mapError(fromContent(at)));
      const currentSha = Option.isSome(current) ? current.value.sha256 : null;
      if (edit.expect !== "any" && edit.expect.priorSha256 !== currentSha)
        return yield* refused(
          "home.conflict",
          409,
          `${describe(at)} changed since it was read. Nothing was written.`,
        );
      if (edit.bytes === null && currentSha === null)
        return yield* refused(
          "home.absent",
          404,
          `${describe(at)} does not exist. Nothing was removed.`,
        );
      // Blob first: the prior bytes an undo restores, and the bytes this write lands.
      if (Option.isSome(current))
        yield* blobs.put(current.value.bytes, true).pipe(Effect.mapError(fromBlob));
      const next =
        edit.bytes === null
          ? null
          : yield* blobs.put(edit.bytes, true).pipe(Effect.mapError(fromBlob));
      const atMs = yield* Clock.currentTimeMillis;
      // Check after asynchronous staging. Desktop inserts the row and performs the file CAS
      // synchronously from here. Once the file lands, a late Stop must leave its evidence intact.
      if (admit) yield* runs.assertRunAdmission(caller, edit.admissionId);
      const recorded = yield* tx("home-write", (t) => {
        if (undoOf !== null) {
          const target = t
            .select({ undoneBySeq: homeWrite.undoneBySeq })
            .from(homeWrite)
            .where(eq(homeWrite.seq, undoOf))
            .get();
          if (!target || target.undoneBySeq !== null) return null;
        }
        const { seq } = t
          .insert(homeWrite)
          .values({
            tier: at.tier,
            homeId: at.homeId,
            publicHomeId,
            relPath: at.relPath,
            sha256: next?.sha256 ?? null,
            priorSha256: currentSha,
            atMs,
            byJson: JSON.stringify(caller),
            state: "pending",
            undoOfSeq: undoOf,
          })
          .returning({ seq: homeWrite.seq })
          .get()!;
        if (undoOf !== null)
          t.update(homeWrite)
            .set({ undoneBySeq: seq })
            .where(eq(homeWrite.seq, undoOf))
            .returning({ seq: homeWrite.seq })
            .all();
        return seq;
      });
      if (recorded === null)
        return yield* refused("home.undone", 409, `Write ${undoOf} was already undone.`);
      inflight.add(recorded);
      const expect = { priorSha256: currentSha };
      const landed = yield* Effect.exit(
        (edit.bytes === null
          ? content.remove(at, expect)
          : content.write(at, edit.bytes, expect)
        ).pipe(Effect.provideService(JournaledHomeWrite, true)),
      );
      if (Exit.isFailure(landed)) {
        // The file did not move: the row is taken back, and so is the undo mark it set.
        yield* tx("home-write-retract", (t) => {
          t.delete(homeWrite).where(eq(homeWrite.seq, recorded)).returning().all();
          if (undoOf !== null)
            t.update(homeWrite)
              .set({ undoneBySeq: null })
              .where(and(eq(homeWrite.seq, undoOf), eq(homeWrite.undoneBySeq, recorded)))
              .returning()
              .all();
        }).pipe(Effect.ensuring(Effect.sync(() => inflight.delete(recorded))));
        const error = Cause.findErrorOption(landed.cause);
        return yield* Option.isSome(error)
          ? Effect.fail(fromContent(at)(error.value))
          : Effect.failCause(landed.cause as Cause.Cause<never>);
      }
      const row = yield* markApplied(recorded).pipe(
        Effect.ensuring(Effect.sync(() => inflight.delete(recorded))),
        Effect.mapError(() =>
          refused(
            "home.db",
            500,
            `${describe(at)} was written, but pe.db could not mark write ${recorded} applied; the next read settles it.`,
          ),
        ),
      );
      return toWrite(row!);
    }).pipe(Effect.uninterruptible);

  /** A row a crash left `pending`: applied if its bytes are there, gone if the prior bytes are. */
  const settle = (rows: ReadonlyArray<Row>) =>
    Effect.forEach(
      rows.filter((row) => row.state === "pending" && !inflight.has(row.seq)),
      (row) =>
        content.read(addressOf(row)).pipe(
          Effect.flatMap((file) => {
            const sha = Option.isSome(file) ? file.value.sha256 : null;
            if (sha === row.sha256) return markApplied(row.seq).pipe(Effect.asVoid);
            if (sha === row.priorSha256)
              return tx("home-write-settle", (t) => {
                t.delete(homeWrite)
                  .where(and(eq(homeWrite.seq, row.seq), eq(homeWrite.state, "pending")))
                  .returning()
                  .all();
                t.update(homeWrite)
                  .set({ undoneBySeq: null })
                  .where(eq(homeWrite.undoneBySeq, row.seq))
                  .returning()
                  .all();
              });
            // Neither: someone else moved the file. The row stays pending, which history never shows.
            return Effect.void;
          }),
          Effect.ignore,
        ),
      { discard: true },
    );

  /** Puts back what `writes` changed, newest first. Never admission-checked: it is the same call's own repair. */
  const compensate = (writes: ReadonlyArray<HomeWrite>, caller: Caller) =>
    Effect.forEach([...writes].reverse(), (write) =>
      Effect.gen(function* () {
        const bytes =
          write.priorSha256 === null
            ? null
            : yield* blobs.get(write.priorSha256).pipe(
                Effect.mapError(fromBlob),
                Effect.flatMap(
                  Option.match({
                    onNone: () =>
                      Effect.fail(
                        refused("home.prior-unavailable", 410, "The prior bytes are gone."),
                      ),
                    onSome: Effect.succeed,
                  }),
                ),
              );
        return yield* applyOne({
          edit: { at: write.at, bytes, expect: { priorSha256: write.sha256 } },
          caller,
          admit: false,
          undoOf: write.seq,
        });
      }).pipe(
        Effect.match({
          onSuccess: () => ({ write, kept: null }),
          onFailure: (error) => ({ write, kept: error.message }),
        }),
      ),
    );

  /** The honest refusal after a failure that followed applied writes: which changed, which came back. */
  const afterRollback = (
    failure: Refused,
    rolled: ReadonlyArray<{ readonly write: HomeWrite; readonly kept: string | null }>,
  ): Refused => {
    if (rolled.length === 0) return failure;
    const restored = rolled.filter((r) => r.kept === null).map((r) => describe(r.write.at));
    const kept = rolled.filter((r) => r.kept !== null);
    if (kept.length === 0)
      return refused(
        failure.problem,
        failure.status,
        `${failure.message} The file changes were undone: ${restored.join(", ")} restored.`,
      );
    return refused(
      "home.rollback-incomplete",
      500,
      `${failure.message} Changed: ${rolled.map((r) => describe(r.write.at)).join(", ")}. ` +
        `Restored: ${restored.length ? restored.join(", ") : "none"}. ` +
        `Still changed: ${kept.map((r) => `${describe(r.write.at)} (${r.kept})`).join(", ")}.`,
    );
  };

  /** Lands each edit in order; a failure undoes the earlier ones and says so. */
  const applyAll = (edits: ReadonlyArray<HomeEdit>, caller: Caller) =>
    Effect.gen(function* () {
      yield* runs.assertRunAdmission(caller);
      const writes: HomeWrite[] = [];
      for (const edit of edits) {
        const write = applyOne({ edit, caller, admit: true, undoOf: null });
        const landed = yield* Effect.exit(
          edit.admissionId === undefined
            ? write
            : Effect.provideService(write, References.PreventSchedulerYield, true),
        );
        if (Exit.isSuccess(landed)) {
          writes.push(landed.value);
          continue;
        }
        const rolled = yield* compensate(writes, caller);
        const error = Cause.findErrorOption(landed.cause);
        return yield* Option.isSome(error)
          ? Effect.fail(afterRollback(error.value, rolled))
          : Effect.failCause(landed.cause);
      }
      return writes;
    });

  const apply = (edits: ReadonlyArray<HomeEdit>, by: Writer) => applyAll(edits, by.caller);

  const applyThen = <A, R>(
    edits: ReadonlyArray<HomeEdit>,
    then: Effect.Effect<A, Refused, R>,
    by: Writer,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { caller } = by;
        const writes = yield* applyAll(edits, caller);
        const after = yield* Effect.exit(restore(then));
        if (Exit.isSuccess(after)) return { writes, result: after.value };
        const rolled = yield* compensate(writes, caller);
        const error = Cause.findErrorOption(after.cause);
        // A defect or an interruption still puts the files back; it then propagates as it was.
        return yield* Option.isSome(error)
          ? Effect.fail(afterRollback(error.value, rolled))
          : Effect.failCause(after.cause as Cause.Cause<never>);
      }),
    );

  const undo = (seq: number, by: Writer) =>
    Effect.gen(function* () {
      const { caller } = by;
      yield* runs.assertRunAdmission(caller);
      const find = read((d) => d.select().from(homeWrite).where(eq(homeWrite.seq, seq)).get());
      const first = yield* find;
      if (!first) return yield* refused("home.undo-unknown", 404, `There is no home write ${seq}.`);
      if (first.state === "pending") yield* settle([first]);
      const row = yield* find;
      if (!row || row.state !== "applied")
        return yield* refused("home.undo-unknown", 404, `Home write ${seq} never landed.`);
      if (row.undoneBySeq !== null)
        return yield* refused(
          "home.undone",
          409,
          `Write ${seq} was already undone by write ${row.undoneBySeq}.`,
        );
      const author = workAuthor(caller)?.key ?? null;
      const at = addressOf(row);
      const saved = { by: JSON.parse(row.byJson) as Caller, at, undoOfSeq: row.undoOfSeq };
      if (!isHomeUndoAuthor(saved, author))
        return yield* refused("home.not-author", 403, "Only the save's author can undo it.");
      // Moved since `seq`: a later write of this file that is still in effect. A later write that
      // was undone, or the restore that undid it, leaves the file as `seq` left it.
      const later = yield* read((d) =>
        d
          .select({ seq: homeWrite.seq })
          .from(homeWrite)
          .where(
            and(
              sameAddress(at),
              gt(homeWrite.seq, seq),
              isNull(homeWrite.undoneBySeq),
              sql`(${homeWrite.undoOfSeq} IS NULL OR ${homeWrite.undoOfSeq} < ${seq})`,
            ),
          )
          .orderBy(asc(homeWrite.seq))
          .all(),
      );
      if (later.length > 0)
        return yield* refused(
          "home.conflict",
          409,
          `${describe(at)} moved since write ${seq} (write ${later[0]!.seq}). Nothing was written.`,
        );
      const bytes =
        row.priorSha256 === null
          ? null
          : yield* blobs.get(row.priorSha256 as Sha256).pipe(
              Effect.mapError(fromBlob),
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      refused(
                        "home.prior-unavailable",
                        410,
                        `The bytes before write ${seq} are unavailable. The file is kept.`,
                      ),
                    ),
                  onSome: Effect.succeed,
                }),
              ),
            );
      return yield* applyOne({
        edit: { at, bytes, expect: { priorSha256: row.sha256 as Sha256 | null } },
        caller,
        admit: true,
        undoOf: seq,
      }).pipe(
        Effect.mapError((error) =>
          error.problem === "home.conflict"
            ? refused(
                "home.conflict",
                409,
                `${describe(at)} moved since write ${seq}. Nothing was written.`,
              )
            : error,
        ),
      );
    });

  const history = (under: ContentAddress): Effect.Effect<ReadonlyArray<HomeWrite>> =>
    Effect.gen(function* () {
      const rows = read((d) =>
        d.select().from(homeWrite).where(underAddress(under)).orderBy(asc(homeWrite.seq)).all(),
      );
      const first = yield* rows;
      const settled = first.some((row) => row.state === "pending")
        ? yield* settle(first).pipe(Effect.andThen(rows))
        : first;
      // A row still pending did not land as far as anyone can tell: history never shows it.
      return settled.filter((row) => row.state === "applied").map(toWrite);
    }).pipe(Effect.orDie);

  return HomesService.of({ apply, applyThen, undo, history });
});

/** `HomesService` over the core's ports. Needs `RunRegistry` from `w2-journal-and-stop`. */
export const homesServiceLayer = Layer.effect(HomesService, makeHomesService);

/* ── HomeRead ─────────────────────────────────────────────────────────────────────────────── */

export interface HomeReadOptions {
  /** A shell without Fleet may supply its own document lookup. */
  readonly projectPointer?: (document: DocumentKey) => Effect.Effect<Option.Option<string>>;
}

/** The tier fact subscribers hold for a settings file, independent of the adapter's opaque home ID. */
export function settingFileDep(at: ContentAddress) {
  const match = HOME_SETTINGS_FILE.exec(at.relPath);
  return match && feedDep.settings(at.tier, match[1]!);
}
const SETTINGS_DIRECTORY = "Settings";
const settingOwner = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const decodeSetting = (
  bytes: Uint8Array,
): { readonly value: unknown; readonly problem: string | null } => {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes).replace(/^﻿/, ""));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? { value, problem: null }
      : { value: null, problem: "The file is not a JSON object" };
  } catch (error) {
    return { value: null, problem: String(error) };
  }
};

const makeHomeRead = (options: HomeReadOptions) =>
  Effect.gen(function* () {
    const content = yield* ContentStore;
    const fleet = Option.getOrUndefined(yield* Effect.serviceOption(RevitFleet));
    const record = (dep: FeedDep) =>
      Effect.gen(function* () {
        yield* (yield* FeedDeps).record(dep);
      });

    const readFile = (at: ContentAddress) =>
      record(feedDep.file(at.homeId, at.relPath)).pipe(
        Effect.andThen(content.read(at)),
        Effect.mapError(fromContent(at)),
      );

    const file = (at: ContentAddress) => {
      const setting = settingFileDep(at);
      return setting ? record(setting).pipe(Effect.andThen(readFile(at))) : readFile(at);
    };

    const list = (under: ContentAddress) =>
      Effect.gen(function* () {
        yield* record(
          under.relPath === ""
            ? feedDep.home(under.homeId)
            : feedDep.file(under.homeId, under.relPath),
        );
        return yield* content.list(under).pipe(Effect.mapError(fromContent(under)));
      });

    const projectHome = (document: DocumentKey) =>
      Effect.gen(function* () {
        yield* record(feedDep.document(document));
        const matches = fleet
          ? (yield* fleet.roster).documents.filter((doc) => doc.act.key === document)
          : [];
        if (matches.length > 1)
          return yield* refused("ambiguous", 409, "More than one open document holds this key.");
        const pointer = fleet
          ? Option.fromNullishOr(matches[0]?.projectHome)
          : options.projectPointer
            ? yield* options.projectPointer(document)
            : Option.none<string>();
        if (Option.isNone(pointer)) return Option.none<HomeRef>();
        return yield* content.locate(pointer.value).pipe(Effect.mapError(fromContent(null)));
      });

    const tiers = (owner: string, document: DocumentKey | null) =>
      Effect.gen(function* () {
        if (!settingOwner.test(owner))
          return yield* refused("home.invalid-owner", 422, `${owner} is not a settings owner.`);
        // Stamp even missing tiers: their first save can invalidate this answer.
        for (const tier of SETTING_TIERS) yield* record(feedDep.settings(tier, owner));
        const homes = yield* content.homes.pipe(Effect.mapError(fromContent(null)));
        const project = document === null ? Option.none<HomeRef>() : yield* projectHome(document);
        const ordered = [
          homes.find((home) => home.tier === "user"),
          Option.getOrUndefined(project),
          homes.find((home) => home.tier === "firm"),
        ].filter((home): home is HomeRef => home !== undefined);
        return yield* Effect.forEach(ordered, (home) =>
          Effect.gen(function* () {
            const at: ContentAddress = {
              tier: home.tier,
              homeId: home.homeId,
              relPath: `${SETTINGS_DIRECTORY}/${owner}.json`,
            };
            const read = yield* Effect.result(readFile(at));
            if (read._tag === "Success" && Option.isSome(read.success)) {
              const { sha256, bytes } = read.success.value;
              return { home, at, sha256, ...decodeSetting(bytes) };
            }
            const problem = read._tag === "Failure" ? read.failure.message : null;
            return { home, at, sha256: null, value: null, problem } satisfies SettingTier;
          }),
        );
      });

    const folders: HomeRead["Service"]["folders"] = (under) =>
      Effect.gen(function* () {
        yield* record(feedDep.home(under.homeId));
        yield* record(feedDep.file(under.homeId, under.relPath));
        const dirs = yield* content.folders(under).pipe(Effect.mapError(fromContent(under)));
        return dirs.map(({ name, read, has }) => {
          const member = <A>(path: string, effect: Effect.Effect<A, ContentError>) => {
            const relPath = `${under.relPath}/${name}/${path}`;
            // The prefix above still invalidates members whose OS names a FeedDep cannot spell.
            return Effect.forEach(
              spelled(() => feedDep.file(under.homeId, relPath)),
              record,
            ).pipe(Effect.andThen(effect), Effect.mapError(fromContent({ ...under, relPath })));
          };
          return {
            name,
            read: (path: string) => member(path, read(path)),
            has: (path: string) => member(path, has(path)),
          };
        });
      });
    return HomeRead.of({ file, list, tiers, projectHome, folders });
  });

/** `HomeRead` over `ContentStore`: every call records its canonical dep into the read's `FeedDeps`. */
export const homeReadLayer = (options: HomeReadOptions = {}) =>
  Layer.effect(HomeRead, makeHomeRead(options));
