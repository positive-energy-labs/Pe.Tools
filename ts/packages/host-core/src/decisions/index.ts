import { and, eq, notInArray } from "drizzle-orm";
import { Clock, Effect, Option, Result } from "effect";
import {
  decisionBytes,
  decisionKeyCode,
  readDecision,
  standing,
  type Caller,
  type DecisionDraft,
  type DecisionFile,
  type DecisionKey,
  type DecisionSetId,
  type decisionsCommands,
  type DocumentKey,
  type PersonKey,
} from "@pe/host-contracts/agent";
import type { z } from "zod";
import { cacheDecision } from "../cache/schema.ts";
import {
  CacheDb,
  ContentStore,
  type ContentAddress,
  type ContentError,
  type ContentStores,
  type Sha256,
} from "../ports.ts";
import { Refused } from "../services.ts";
import { sha256Hex } from "../sha256.ts";

export interface DecisionPlace {
  readonly homeId: string;
  readonly set: DecisionSetId;
  readonly label: string;
  readonly rootChars: number;
}
type ReadPlace = Omit<DecisionPlace, "rootChars">;

type RecordInput = z.output<(typeof decisionsCommands)["decisions.record"]["input"]>;
export interface DocumentDecisions {
  record(
    input: RecordInput,
    document: { readonly key: DocumentKey },
    caller: Caller,
  ): Effect.Effect<unknown, Refused>;
}

export const DECISION_PATH_LIMIT = 290;
const FILE = /^([0-9a-f]{64})\.json$/;
const STORE_CHARS = "/.pe/decisions/".length + 32 + "/".length + 64 + ".json".length;

const inHome = (place: ReadPlace, relPath: string): ContentAddress => ({
  tier: "project",
  homeId: place.homeId,
  relPath,
});
export const decisionFolder = (set: DecisionSetId) => `.pe/decisions/${set}`;
const BLOBS = ".pe/blobs";
const fileIn = (folder: ContentAddress, name: string): ContentAddress => ({
  ...folder,
  relPath: `${folder.relPath}/${name}`,
});

export const MOVED_OR_COPY =
  "This model is open from somewhere other than where it was stamped. Answer moved or copy first; until then Pe does not know which decision set it belongs to.";
export const lastRulings = (folder: string, held: boolean) =>
  `The project folder ${folder} cannot be reached from this computer right now. ${held ? "Pe is using the last rulings this computer read from it; anything newer is missing." : "No rulings from it are saved on this computer, so none are used; that is not the same as nothing decided."}`;
export const folderUnreachable = (folder: string) =>
  `The project folder ${folder} cannot be reached from this computer right now. Pe cannot say what has been decided there; that is not the same as nothing decided.`;

const osCode = ({ cause }: ContentError) =>
  cause instanceof Error && "code" in cause ? `, ${String(cause.code)}` : "";

const unreachable = (place: ReadPlace) => (cause: ContentError) =>
  new Refused({
    next: { kind: "again" },
    problem: "decision.folder-unreachable",
    status: 503,
    message: `The project folder ${place.label} cannot be reached from this computer right now (${cause.code}${osCode(cause)}). Pe cannot say what has been decided there; that is not the same as nothing decided.`,
  });

const writeFailed = (place: ReadPlace) => (cause: ContentError) =>
  new Refused({
    next: { kind: "again" },
    problem: "decision.folder-unreachable",
    status: 503,
    message: `Pe could not save to ${place.label} (${cause.code}${osCode(cause)}).`,
  });

const fits = (place: DecisionPlace) =>
  place.rootChars + STORE_CHARS < DECISION_PATH_LIMIT
    ? Effect.void
    : Effect.fail(
        new Refused({
          next: { kind: "person" },
          problem: "decision.path-too-long",
          status: 409,
          message: `The project folder ${place.label} sits ${place.rootChars} characters deep, counted as a Windows path. A decision file adds ${STORE_CHARS}, and Windows and Google Drive fail near ${DECISION_PATH_LIMIT}. Nothing was written. Move the project folder to a shorter path.`,
        }),
      );

const put = (address: ContentAddress, bytes: Uint8Array, sha256: string) =>
  Effect.flatMap(ContentStore, (content) =>
    content.write(address, bytes, { priorSha256: null }).pipe(
      Effect.asVoid,
      Effect.catchIf(
        (error) => error.code === "conflict" && typeof error.actualSha256 === "string",
        (error) =>
          error.actualSha256 === sha256
            ? Effect.void
            : Effect.asVoid(
                content.write(address, bytes, { priorSha256: error.actualSha256 as Sha256 }),
              ),
      ),
    ),
  );

const storesOf = (place: ReadPlace, relPath: string) =>
  Effect.flatMap(ContentStore, (content) => content.stores(inHome(place, relPath))).pipe(
    Effect.mapError(unreachable(place)),
  );

const wholeBytes = Effect.fn("decisions.wholeBytes")(function* (
  { folders }: ContentStores,
  name: string,
  sha256: string,
) {
  const content = yield* ContentStore;
  let failed: ContentError | undefined;
  for (const { at } of folders.filter(({ names }) => names.includes(name))) {
    const file = yield* Effect.result(content.read(fileIn(at, name)));
    if (Result.isFailure(file)) failed = file.failure;
    else if (Option.isSome(file.success) && file.success.value.sha256 === sha256)
      return file.success.value.bytes;
  }
  return failed ? yield* failed : null;
});

const listSet = (place: ReadPlace, set: DecisionSetId) =>
  Effect.map(storesOf(place, decisionFolder(set)), (stores) => {
    const names = stores.folders.flatMap((folder) => folder.names);
    return { stores, present: [...new Set(names.flatMap((name) => FILE.exec(name)?.[1] ?? []))] };
  });

type CacheRead = Parameters<Parameters<(typeof CacheDb)["Service"]["read"]>[0]>[0];
const heldFiles = (set: DecisionSetId) => (db: CacheRead) =>
  db
    .select()
    .from(cacheDecision)
    .where(eq(cacheDecision.setId, set))
    .orderBy(cacheDecision.sha256)
    .all()
    .flatMap(({ sha256, json }): DecisionFile[] => {
      const read = readDecision(new TextEncoder().encode(json));
      return read.ok ? [{ sha256, decision: read.decision }] : [];
    });

export const foldDecisions = Effect.fn("decisions.fold")(function* (place: ReadPlace) {
  const cache = yield* CacheDb;
  const { stores, present } = yield* listSet(place, place.set);
  const held = new Set((yield* cache.read(heldFiles(place.set))).map((file) => file.sha256));
  const arrived = yield* Effect.forEach(
    present.filter((sha256) => !held.has(sha256)),
    (sha256) =>
      wholeBytes(stores, `${sha256}.json`, sha256).pipe(
        Effect.map((bytes) =>
          bytes && readDecision(bytes).ok
            ? [{ sha256, json: new TextDecoder().decode(bytes) }]
            : [],
        ),
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: 8 },
  );
  const files = yield* cache.tx("decisions.fold", (tx) => {
    tx.delete(cacheDecision)
      .where(and(eq(cacheDecision.setId, place.set), notInArray(cacheDecision.sha256, present)))
      .all();
    for (const row of arrived.flat())
      tx.insert(cacheDecision)
        .values({ setId: place.set, ...row })
        .onConflictDoNothing()
        .all();
    return heldFiles(place.set)(tx);
  });
  return { files, unusable: present.length - files.length, target: stores.target };
});

const standingOf = (files: readonly DecisionFile[], key: DecisionKey) => {
  const code = decisionKeyCode(key);
  return standing(files.filter((file) => decisionKeyCode(file.decision.key) === code));
};

const readingOf = (files: readonly DecisionFile[], unusable: number, only?: DecisionKey) => {
  const keys = new Map<string, DecisionKey>();
  const heard = new Map<PersonKey, string>();
  for (const { decision } of files) {
    keys.set(decisionKeyCode(decision.key), decision.key);
    if ((heard.get(decision.recordedBy) ?? "") < decision.recordedAt)
      heard.set(decision.recordedBy, decision.recordedAt);
  }
  return {
    decisions: (only ? [only] : [...keys.values()]).map((key) => ({
      key,
      ...standingOf(files, key),
    })),
    heard: [...heard]
      .map(([person, lastRecordedAt]) => ({ person, lastRecordedAt }))
      .sort((a, b) => (a.person < b.person ? -1 : 1)),
    unusable,
  };
};

export const readDecisions = (place: ReadPlace, only?: DecisionKey) =>
  Effect.map(foldDecisions(place), ({ files, unusable }) => readingOf(files, unusable, only));
export const lastReadDecisions = (set: DecisionSetId) =>
  Effect.flatMap(CacheDb, (cache) => cache.read(heldFiles(set))).pipe(
    Effect.orElseSucceed(() => []),
    Effect.map((files) => readingOf(files, 0)),
  );

export const recordDecision = Effect.fn("decisions.record")(function* (
  place: DecisionPlace,
  draft: DecisionDraft,
  recordedBy: PersonKey,
  saw: readonly string[],
) {
  yield* fits(place);
  const seen = yield* foldDecisions(place);
  const before = standingOf(seen.files, draft.key);
  if (before.replaces.length !== new Set(saw).size || before.replaces.some((s) => !saw.includes(s)))
    return { recorded: false as const, standing: before, unusable: seen.unusable };
  if (draft.kind === "withdrawal" && before.open.length === 0)
    return yield* new Refused({
      next: { kind: "again" },
      problem: "decision.nothing-to-withdraw",
      status: 409,
      message: "Nothing is recorded for this subject and cell, so there is nothing to withdraw.",
    });
  const bytes = decisionBytes({
    ...draft,
    v: 1,
    recordedBy,
    recordedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
    replaces: before.replaces,
  });
  const sha256 = sha256Hex(bytes);
  yield* put(fileIn(seen.target, `${sha256}.json`), bytes, sha256).pipe(
    Effect.mapError(writeFailed(place)),
  );
  const after = yield* foldDecisions(place);
  return {
    recorded: true as const,
    sha256,
    standing: standingOf(after.files, draft.key),
    unusable: after.unusable,
  };
});

export const citeDocument = Effect.fn("decisions.cite")(function* (
  place: DecisionPlace,
  bytes: Uint8Array,
) {
  yield* fits(place);
  const sha256 = sha256Hex(bytes);
  const { target } = yield* storesOf(place, BLOBS);
  yield* put(fileIn(target, sha256), bytes, sha256).pipe(Effect.mapError(writeFailed(place)));
  return sha256;
});

export const citedDocument = Effect.fn("decisions.cited")(function* (
  place: DecisionPlace,
  sha256: string,
) {
  const stores = yield* storesOf(place, BLOBS);
  const bytes = yield* wholeBytes(stores, sha256, sha256).pipe(Effect.mapError(unreachable(place)));
  if (bytes) return bytes;
  return yield* stores.folders.some(({ names }) => names.includes(sha256))
    ? new Refused({
        next: { kind: "again" },
        problem: "decision.citation-damaged",
        status: 409,
        message: `The cited document ${sha256} in ${place.label} does not match its hash, so it was not opened. It may still be arriving; otherwise cite the original document again.`,
      })
    : new Refused({
        next: { kind: "again" },
        problem: "decision.citation-missing",
        status: 404,
        message: `The cited document ${sha256} is not in ${place.label}. It may still be arriving.`,
      });
});

export const seedable = (place: DecisionPlace) =>
  Effect.andThen(fits(place), Effect.asVoid(listSet(place, place.set)));

export const seedDecisions = Effect.fn("decisions.seed")(function* (
  place: DecisionPlace,
  from: DecisionSetId,
) {
  yield* fits(place);
  const { stores, present } = yield* listSet(place, from);
  const { target } = yield* storesOf(place, decisionFolder(place.set));
  let files = 0;
  let skipped = 0;
  for (const sha256 of present) {
    const name = `${sha256}.json`;
    const bytes = yield* wholeBytes(stores, name, sha256).pipe(Effect.mapError(unreachable(place)));
    if (!bytes) {
      skipped++;
      continue;
    }
    yield* put(fileIn(target, name), bytes, sha256).pipe(Effect.mapError(writeFailed(place)));
    files++;
  }
  return { from, files, skipped };
});
