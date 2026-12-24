import { and, eq, notInArray } from "drizzle-orm";
import { Clock, Effect, Option } from "effect";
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
  read(document: {
    readonly key: DocumentKey;
  }): Effect.Effect<Effect.Success<ReturnType<typeof readDecisions>>, Refused>;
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
const setFolder = (place: ReadPlace, set: DecisionSetId) => inHome(place, decisionFolder(set));
const fileAt = (place: ReadPlace, set: DecisionSetId, sha256: string) =>
  inHome(place, `.pe/decisions/${set}/${sha256}.json`);
const blobAt = (place: DecisionPlace, sha256: string) => inHome(place, `.pe/blobs/${sha256}`);

export const MOVED_OR_COPY =
  "This model is open from somewhere other than where it was stamped. Answer moved or copy first; until then Pe does not know which decision set it belongs to.";
export const folderUnreachable = (folder: string) =>
  `The project folder ${folder} cannot be reached from this computer right now. Pe cannot say what has been decided there; that is not the same as nothing decided.`;

const unreachable = (place: ReadPlace) => (cause: ContentError) =>
  new Refused({
    problem: "decision.folder-unreachable",
    status: 503,
    message: `The project folder ${place.label} cannot be reached from this computer right now (${cause.code}). Pe cannot say what has been decided there; that is not the same as nothing decided.`,
  });

const fits = (place: DecisionPlace) =>
  place.rootChars + STORE_CHARS < DECISION_PATH_LIMIT
    ? Effect.void
    : Effect.fail(
        new Refused({
          problem: "decision.path-too-long",
          status: 409,
          message: `The project folder ${place.label} sits ${place.rootChars} characters deep. A decision file adds ${STORE_CHARS}, and Windows and Google Drive fail near ${DECISION_PATH_LIMIT}. Nothing was written. Move the project folder to a shorter path.`,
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

const wholeNames = (place: ReadPlace, set: DecisionSetId) =>
  Effect.flatMap(ContentStore, (content) => content.names(setFolder(place, set))).pipe(
    Effect.map((names) => names.flatMap((name) => FILE.exec(name)?.[1] ?? [])),
    Effect.mapError(unreachable(place)),
  );

export const foldDecisions = Effect.fn("decisions.fold")(function* (place: ReadPlace) {
  const content = yield* ContentStore;
  const cache = yield* CacheDb;
  const present = yield* wholeNames(place, place.set);
  const here = and(eq(cacheDecision.homeId, place.homeId), eq(cacheDecision.setId, place.set));
  const folded = (db: Parameters<Parameters<typeof cache.read>[0]>[0]) =>
    db
      .select({ sha256: cacheDecision.sha256, json: cacheDecision.json })
      .from(cacheDecision)
      .where(here)
      .all();
  const held = new Set((yield* cache.read(folded)).map((row) => row.sha256));
  const arrived = yield* Effect.forEach(
    present.filter((sha256) => !held.has(sha256)),
    (sha256) =>
      content.read(fileAt(place, place.set, sha256)).pipe(
        Effect.map((file) =>
          Option.isSome(file) && file.value.sha256 === sha256 && readDecision(file.value.bytes).ok
            ? [{ sha256, json: new TextDecoder().decode(file.value.bytes) }]
            : [],
        ),
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: 8 },
  );
  yield* cache.tx("decisions.fold", (tx) => {
    tx.delete(cacheDecision)
      .where(present.length ? and(here, notInArray(cacheDecision.sha256, present)) : here)
      .all();
    for (const row of arrived.flat())
      tx.insert(cacheDecision)
        .values({ homeId: place.homeId, setId: place.set, ...row })
        .onConflictDoNothing()
        .all();
  });
  const files = (yield* cache.read(folded)).flatMap(({ sha256, json }): DecisionFile[] => {
    const read = readDecision(new TextEncoder().encode(json));
    return read.ok ? [{ sha256, decision: read.decision }] : [];
  });
  return { files, unusable: present.length - files.length };
});

const standingOf = (files: readonly DecisionFile[], key: DecisionKey) => {
  const code = decisionKeyCode(key);
  return standing(files.filter((file) => decisionKeyCode(file.decision.key) === code));
};

export const readDecisions = (place: ReadPlace, only?: DecisionKey) =>
  Effect.map(foldDecisions(place), ({ files, unusable }) => {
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
  });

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
  yield* put(fileAt(place, place.set, sha256), bytes, sha256).pipe(
    Effect.mapError(unreachable(place)),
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
  yield* put(blobAt(place, sha256), bytes, sha256).pipe(Effect.mapError(unreachable(place)));
  return sha256;
});

export const citedDocument = (place: DecisionPlace, sha256: string) =>
  Effect.flatMap(ContentStore, (content) => content.read(blobAt(place, sha256))).pipe(
    Effect.map(
      Option.flatMap((file) =>
        file.sha256 === sha256 ? Option.some(file.bytes) : Option.none<Uint8Array>(),
      ),
    ),
    Effect.mapError(unreachable(place)),
  );

export const seedable = (place: DecisionPlace) =>
  Effect.andThen(fits(place), Effect.asVoid(wholeNames(place, place.set)));

export const seedDecisions = Effect.fn("decisions.seed")(function* (
  place: DecisionPlace,
  from: DecisionSetId,
) {
  yield* fits(place);
  const content = yield* ContentStore;
  let files = 0;
  let skipped = 0;
  for (const sha256 of yield* wholeNames(place, from)) {
    const source = yield* content
      .read(fileAt(place, from, sha256))
      .pipe(Effect.mapError(unreachable(place)));
    if (Option.isNone(source) || source.value.sha256 !== sha256) {
      skipped++;
      continue;
    }
    yield* put(fileAt(place, place.set, sha256), source.value.bytes, sha256).pipe(
      Effect.mapError(unreachable(place)),
    );
    files++;
  }
  return { from, files, skipped };
});
