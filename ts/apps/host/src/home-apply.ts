/**
 * The desktop door onto `@pe/host-core`'s `HomesService` (ADR 0072 seam 5), the one way Settings
 * and Pod member saves, their undo and Aperture's file-first save reach a home. The core lands
 * blob, then the `home_write` row, then the file through the desktop `ContentStore` (temp file,
 * fsync, rename: on a first save too), and retracts the row when the file step fails. This module
 * only turns the app's `(tier, home root, file)` into a logical address and runs the core's
 * effects; nothing it records names an OS path.
 */
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Caller } from "@pe/host-contracts/agent";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import {
  AuthorityDb,
  ContentStore,
  HomesService,
  Refused,
  RequestIdentity,
  RunRegistry,
  writerFromContext,
  type ContentAddress,
  type ContentError,
  type HomeEdit,
  type HomeTier,
  type HomeWrite,
  type RequestIdentityValue,
  type Sha256,
} from "@pe/host-core";
import { homesServiceLayer, homeWrite } from "@pe/host-core/homes";
import { Cause, Context, Effect, Exit, Layer, Option } from "effect";
import { homeIdOf } from "./home-file-kind.ts";
import { desktopAuthorityDbLayer } from "./local/authority-db.ts";
import { desktopBlobStoreLayer } from "./local/blob-store.ts";
import { desktopContentStoreLayer } from "./local/content-store.ts";

export { homeFileKind, homeIdOf } from "./home-file-kind.ts";

/** A file the app found by OS path: the home it sits in, and the pointer that found a project home. */
export interface HomeFileAt {
  readonly tier: HomeTier;
  readonly root: string;
  readonly path: string;
  readonly pointer?: string | null;
}

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

const fromContent = (error: ContentError) =>
  error.code === "home-unavailable"
    ? refused("home.unavailable", 503, "The home is not available.")
    : refused(
        `home.${error.code}`,
        error.code === "denied" ? 403 : 500,
        `The home refused: ${error.code}.`,
      );

/**
 * The logical address of a file under a home root, checked against the home the `ContentStore`
 * resolves now: a root that moved since the caller read it writes nothing.
 */
const resolveHomeAddress = (
  { tier, root, path, pointer }: HomeFileAt,
  content: ContentStore["Service"],
  listedHomes?: ReadonlyArray<import("@pe/host-core").HomeRef>,
) =>
  Effect.gen(function* () {
    const under = relative(root, path);
    if (!under || isAbsolute(under) || under.split(sep)[0] === "..")
      return yield* refused("home.invalid-path", 422, `${path} is not inside its home.`);
    const homes =
      tier === "project"
        ? pointer
          ? Option.toArray(yield* content.locate(pointer).pipe(Effect.mapError(fromContent)))
          : []
        : (listedHomes ?? (yield* content.homes.pipe(Effect.mapError(fromContent))));
    const homeId = homeIdOf(tier, root);
    if (!homes.some((home) => home.tier === tier && home.homeId === homeId))
      return yield* refused(
        "home.conflict",
        409,
        `The ${tier} home changed since it was read. Nothing was written.`,
      );
    return { tier, homeId, relPath: under.split(sep).join("/") } satisfies ContentAddress;
  });

export const addressOf = (file: HomeFileAt) =>
  Effect.flatMap(ContentStore, (content) => resolveHomeAddress(file, content));

export type HomesServices = HomesService | ContentStore | AuthorityDb | RunRegistry;

export type HomeOutcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly refused: Refused };

/**
 * Runs one Homes effect against the booted host's single `@pe/host-core` service context under the
 * caller's real `RequestIdentity` (zero module globals, zero second `desktopHostLayer`, P-030/P-070).
 */
export async function runHomes<A>(
  services: Context.Context<HomesServices>,
  identity: RequestIdentityValue,
  effect: Effect.Effect<A, Refused, HomesServices | RequestIdentity>,
): Promise<HomeOutcome<A>> {
  // effect-edge: island, phase 5
  const exit = await Effect.runPromiseExit(
    Effect.provideService(effect, RequestIdentity, identity).pipe(Effect.provideContext(services)),
  );
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failure)) return { ok: false, refused: failure.value };
  throw Cause.squash(exit.cause);
}

/** One file write or deletion (`bytes: null`) in a `HomesService.apply` batch. */
export interface HomeFileEdit {
  readonly file: HomeFileAt;
  readonly bytes: Uint8Array | string | null;
  readonly expectedSha256: string | null;
}

const toHomeEdit = (
  { file, bytes, expectedSha256 }: HomeFileEdit,
  content: ContentStore["Service"],
  listed?: ReadonlyArray<import("@pe/host-core").HomeRef>,
) =>
  Effect.map(
    resolveHomeAddress(file, content, listed),
    (at): HomeEdit => ({
      at,
      bytes: typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes,
      expect: { priorSha256: expectedSha256 as Sha256 | null },
    }),
  );

/** Save or delete (`bytes: null`) one file through `HomesService.apply` under the caller's real `RequestIdentity`. */
export const applyHome = async (
  services: Context.Context<HomesServices>,
  file: HomeFileAt,
  bytes: Uint8Array | string | null,
  expectedSha256: string | null,
  identity: RequestIdentityValue,
): Promise<HomeOutcome<HomeWrite>> => {
  const res = await applyHomeEdits(services, [{ file, bytes, expectedSha256 }], identity);
  return res.ok ? { ok: true, value: res.value[0]! } : res;
};

/**
 * Apply file writes/deletions through `HomesService.apply` with real `home_write.seq` history and
 * automatic rollback on failure. With `concurrency > 1`, leading edits run concurrently and the
 * final edit (e.g. `pod.json`) lands strictly last; any failure rolls back every landed write.
 */
export const applyHomeEdits = (
  services: Context.Context<HomesServices>,
  edits: readonly HomeFileEdit[],
  identity: RequestIdentityValue,
  options?: { readonly concurrency?: number },
): Promise<HomeOutcome<readonly HomeWrite[]>> =>
  runHomes(
    services,
    identity,
    Effect.gen(function* () {
      const by = yield* writerFromContext;
      const content = yield* ContentStore;
      const homes = yield* HomesService;
      const listed = edits.some((e) => e.file.tier !== "project")
        ? yield* content.homes.pipe(Effect.mapError(fromContent))
        : undefined;
      const resolved = yield* Effect.forEach(edits, (e) => toHomeEdit(e, content, listed));
      if (!options?.concurrency || options.concurrency <= 1 || resolved.length <= 1)
        return yield* homes.apply(resolved, by);
      const settled = yield* Effect.forEach(
        resolved.slice(0, -1),
        (edit) => Effect.exit(homes.apply([edit], by)),
        { concurrency: options.concurrency },
      );
      const landed = settled.flatMap((exit) => (Exit.isSuccess(exit) ? exit.value : []));
      const failed = settled.find(Exit.isFailure);
      const tail = failed ? undefined : yield* Effect.exit(homes.apply([resolved.at(-1)!], by));
      const failure = failed ?? (tail && Exit.isFailure(tail) ? tail : undefined);
      if (failure) {
        for (const write of [...landed].reverse())
          yield* homes.undo(write.seq, by).pipe(Effect.ignore);
        return yield* Effect.failCause(failure.cause);
      }
      return [...landed, ...(tail && Exit.isSuccess(tail) ? tail.value : [])];
    }),
  );

/** Reuse the booted host's `HomesServices` or build a scoped real one for standalone callers/tests. */
export async function withHomesServices<A>(
  provided: Context.Context<HomesServices> | undefined,
  machine: StateRoot,
  homeRoot: string,
  fn: (services: Context.Context<HomesServices>) => Promise<A>,
): Promise<A> {
  if (provided) return fn(provided);
  const base = Layer.mergeAll(
    desktopAuthorityDbLayer(join(machine.state, "pe.db")),
    desktopBlobStoreLayer(join(machine.state, "blobs")),
    desktopContentStoreLayer({
      resolveHomes: async () => [{ tier: "user", root: homeRoot, writable: true }],
      stateRoot: () => stateTree(dirname(machine.state)),
    }),
    Layer.succeed(
      RunRegistry,
      RunRegistry.of({
        open: () => Effect.void,
        apply: () => Effect.void,
        assertRunAdmission: () => Effect.void,
      }),
    ),
  );
  // effect-edge: island, phase 5
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const ctx = yield* Layer.build(
          Layer.mergeAll(base, homesServiceLayer.pipe(Layer.provide(base))),
        );
        return yield* Effect.promise(() => fn(ctx));
      }),
    ),
  );
}

/** File first: save, then `then`; a failing `then` undoes the save and says what was restored. */
export const applyHomeThen = <A>(
  services: Context.Context<HomesServices>,
  file: HomeFileAt,
  bytes: Uint8Array | string,
  expectedSha256: string | null,
  identity: RequestIdentityValue,
  then: () => Promise<A>,
  thenRefused: (error: unknown) => Refused,
): Promise<HomeOutcome<{ readonly write: HomeWrite; readonly result: A }>> =>
  runHomes(
    services,
    identity,
    Effect.gen(function* () {
      const by = yield* writerFromContext;
      const edit = yield* toHomeEdit({ file, bytes, expectedSha256 }, yield* ContentStore);
      const { writes, result } = yield* (yield* HomesService).applyThen(
        [edit],
        Effect.tryPromise({ try: then, catch: thenRefused }),
        by,
      );
      return { write: writes[0]!, result };
    }),
  );

/** Undo write `seq` under the caller's real `RequestIdentity`. */
export const undoHome = (
  services: Context.Context<HomesServices>,
  seq: number,
  identity: RequestIdentityValue,
) =>
  runHomes(
    services,
    identity,
    Effect.gen(function* () {
      const by = yield* writerFromContext;
      return yield* (yield* HomesService).undo(seq, by);
    }),
  );

/** One `home_write` row as the Timeline shows it. */
export type HomeWriteRecord = HomeWrite & {
  readonly by: Caller;
  readonly undoOfSeq: number | null;
};

/** Every applied home write in `seq` order, with its author. */
export const homeWriteLog = (
  services: Context.Context<AuthorityDb>,
): Promise<readonly HomeWriteRecord[]> =>
  // effect-edge: island, phase 5
  Effect.runPromise(
    Effect.flatMap(AuthorityDb, (db) =>
      db.read((d) => d.select().from(homeWrite).orderBy(homeWrite.seq).all()),
    ).pipe(
      Effect.orDie,
      Effect.map((rows) =>
        rows
          .filter((r) => r.state === "applied")
          .map((r) => ({
            seq: r.seq,
            at: { tier: r.tier as HomeTier, homeId: r.homeId, relPath: r.relPath },
            sha256: r.sha256 as Sha256 | null,
            priorSha256: r.priorSha256 as Sha256 | null,
            atMs: r.atMs,
            undoneBySeq: r.undoneBySeq,
            undoOfSeq: r.undoOfSeq,
            by: JSON.parse(r.byJson) as Caller,
          })),
      ),
      Effect.provideContext(services),
    ),
  );
