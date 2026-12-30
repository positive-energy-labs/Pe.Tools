import type { RefusalCode } from "@pe/host-contracts/agent";
import { Effect, Option } from "effect";
import { AuthorityDb, BlobStore, type CoreDb, type Sha256, type Sync } from "../ports.ts";
import { Refused } from "../services.ts";
import { readKv } from "../space/observations.ts";
import {
  headSchema,
  NS_HEAD,
  NS_REV,
  parseRow,
  revisionSchema,
  revKey,
  type Head,
} from "./alternative-rows.ts";

const refused = (problem: RefusalCode, status: number, message: string) =>
  new Refused({ next: { kind: "again" }, problem, status, message });

export const makeAlternativeReader = Effect.gen(function* () {
  const authority = yield* AuthorityDb;
  const blobs = yield* BlobStore;
  const read = <A>(f: (db: CoreDb) => Sync<A>) =>
    authority
      .read(f)
      .pipe(
        Effect.mapError(() =>
          refused("alternative.unavailable", 503, "Alternative storage could not be read"),
        ),
      );
  const fetch = (sha: string) =>
    blobs.get(sha as Sha256).pipe(
      Effect.map((found) =>
        Option.isSome(found)
          ? ({ kind: "verified", bytes: found.value } as const)
          : ({ kind: "missing" } as const),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          error.code === "corrupt"
            ? ({ kind: "corrupt" } as const)
            : ({ kind: "missing" } as const),
        ),
      ),
    );

  const loadHead = Effect.fn("Alternatives.head")(function* (id: string) {
    const head = parseRow(headSchema, yield* read((db) => readKv(db, NS_HEAD, id)));
    if (head?.alternativeId !== id)
      return yield* refused(
        "alternative.unknown",
        404,
        `Alternative '${id}' is not stored. op:alternatives.list names the ones kept for a document.`,
      );
    return head;
  });
  const loadRevision = Effect.fn("Alternatives.revision")(function* (head: Head, revision: number) {
    const found = parseRow(
      revisionSchema,
      yield* read((db) => readKv(db, NS_REV, revKey(head.alternativeId, revision))),
    );
    if (found?.revision !== revision)
      return yield* refused(
        "alternative.unknown",
        404,
        `Alternative '${head.name}' has no revision ${revision}; its latest is ${head.latest}.`,
      );
    return found;
  });

  return { fetch, loadHead, loadRevision };
});
