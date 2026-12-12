/**
 * The desktop door onto `@pe/host-core`'s `HomesService` (ADR 0072 seam 5), the one way Settings
 * and Pod member saves, their undo and Aperture's file-first save reach a home. The core lands
 * blob, then the `home_write` row, then the file through the desktop `ContentStore` (temp file,
 * fsync, rename: on a first save too), and retracts the row when the file step fails. This module
 * only turns the app's `(tier, home root, file)` into a logical address and runs the core's
 * effects; nothing it records names an OS path.
 */
import { randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import type { Caller } from "@pe/host-contracts/agent";
import { homeKind } from "@pe/host-contracts/node/kinds";
import {
  AuthorityDb,
  BlobStore,
  ContentStore,
  HomesService,
  Refused,
  RequestIdentity,
  RunRegistry,
  writer,
  type ContentAddress,
  type ContentError,
  type HomeEdit,
  type HomeTier,
  type HomeWrite,
  type Sha256,
} from "@pe/host-core";
import { homesServiceLayer, homeWrite } from "@pe/host-core/homes";
import { createCasStore } from "@pe/host-internal/cas";
import { desktopHomeId } from "@pe/host-internal/home-files";
import { Cause, Effect, Exit, Layer, ManagedRuntime, Option } from "effect";
import { z } from "zod";
import { commandCheckpoint, originOf } from "./control.ts";
import { hostOwnership, hostPeDb, hostState } from "./host-ownership.ts";
// The adapter modules, not the `local/index.ts` barrel: the barrel's principal verifier reaches
// `command-registry.ts`, which imports this module's settings callers while it loads.
import { makeDesktopAuthorityDb } from "./local/authority-db.ts";
import { makeDesktopBlobStore } from "./local/blob-store.ts";
import { desktopContentStoreLayer } from "./local/content-store.ts";

/** Any file in a home, by its path segments under the home root. */
export const homeFileKind = homeKind({
  schema: z.unknown(),
  place: (_parts: readonly string[]) => "Home file",
  segments: (parts: readonly string[]) => parts,
});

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
export const addressOf = ({ tier, root, path, pointer }: HomeFileAt) =>
  Effect.gen(function* () {
    const under = relative(root, path);
    if (!under || isAbsolute(under) || under.split(sep)[0] === "..")
      return yield* refused("home.invalid-path", 422, `${path} is not inside its home.`);
    const content = yield* ContentStore;
    const homes =
      tier === "project"
        ? pointer
          ? Option.toArray(yield* content.locate(pointer).pipe(Effect.mapError(fromContent)))
          : []
        : yield* content.homes.pipe(Effect.mapError(fromContent));
    const homeId = desktopHomeId(tier, root);
    if (!homes.some((home) => home.tier === tier && home.homeId === homeId))
      return yield* refused(
        "home.conflict",
        409,
        `The ${tier} home changed since it was read. Nothing was written.`,
      );
    return { tier, homeId, relPath: under.split(sep).join("/") } satisfies ContentAddress;
  });

/** The same address for the whole home (`relPath: ""`), for history reads. */
export const homeIdOf = (tier: HomeTier, root: string) => desktopHomeId(tier, root);

// The ports read the host's current pe.db and state root on every call, so a test or a restart
// that moves the host root never writes through a stale handle. Built on first use, not at import:
// `local/content-store.ts` imports `homeFileKind` from here, so this module can load before it.
const ports = () =>
  Layer.mergeAll(
    Layer.succeed(AuthorityDb, {
      get incarnation() {
        return hostPeDb().incarnation;
      },
      get fence() {
        return makeDesktopAuthorityDb(hostPeDb()).fence;
      },
      read: (f) => makeDesktopAuthorityDb(hostPeDb()).read(f),
      tx: (label, f) => makeDesktopAuthorityDb(hostPeDb()).tx(label, f),
    } satisfies AuthorityDb["Service"]),
    Layer.succeed(BlobStore, {
      put: (bytes, durable) => blobStore().put(bytes, durable),
      get: (sha256) => blobStore().get(sha256),
      stat: (sha256) => blobStore().stat(sha256),
      stream: (sha256) => blobStore().stream(sha256),
    } satisfies BlobStore["Service"]),
    desktopContentStoreLayer(),
    // Admission is the host's live run registry, the one every command door checks (ADR 0038).
    Layer.succeed(RunRegistry, {
      open: () => Effect.void,
      apply: () => Effect.void,
      assertRunAdmission: (caller) =>
        Effect.try({
          try: () => commandCheckpoint(originOf(caller)),
          catch: (error) =>
            refused("run.stopped", 409, error instanceof Error ? error.message : String(error)),
        }),
    } satisfies RunRegistry["Service"]),
  );
const blobStore = () =>
  makeDesktopBlobStore(
    createCasStore(hostState().directory("host", hostOwnership.serviceName).path),
  );

// ponytail: one runtime per process until the shell composes `HomesService` itself (MAP wave 4,
// `w3-shell-boot-and-globals-purge`); its ports hold no state of their own.
let runtime:
  | ManagedRuntime.ManagedRuntime<HomesService | ContentStore | AuthorityDb | RunRegistry, never>
  | undefined;
const homesRuntime = () =>
  (runtime ??= ManagedRuntime.make(homesServiceLayer.pipe(Layer.provideMerge(ports()))));

export type HomeOutcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly refused: Refused };

/** Runs one Homes effect as `caller`. A refusal is a value; a defect stays a rejection. */
export async function runHomes<A>(
  caller: Caller,
  effect: Effect.Effect<
    A,
    Refused,
    HomesService | ContentStore | AuthorityDb | RunRegistry | RequestIdentity
  >,
): Promise<HomeOutcome<A>> {
  // The app's Settings and Pod doors are Promise code until the shell composes HomesService
  // (MAP wave 4); the core service itself stays on the fiber.
  // effect-edge: island, phase 5
  const exit = await homesRuntime().runPromiseExit(
    effect.pipe(
      Effect.provideService(RequestIdentity, {
        requestId: randomUUID(),
        caller,
        readOnly: false,
      }),
    ),
  );
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failure)) return { ok: false, refused: failure.value };
  throw Cause.squash(exit.cause);
}

/** One edit of a file found by OS path. `expectedSha256: null` means the file must not exist. */
const editAt = (
  file: HomeFileAt,
  bytes: Uint8Array | string | null,
  expectedSha256: string | null,
) =>
  Effect.map(
    addressOf(file),
    (at): HomeEdit => ({
      at,
      bytes: typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes,
      expect: { priorSha256: expectedSha256 as Sha256 | null },
    }),
  );

/** Save one file through `HomesService.apply`. */
export const applyHome = (
  file: HomeFileAt,
  bytes: Uint8Array | string,
  expectedSha256: string | null,
  caller: Caller,
): Promise<HomeOutcome<HomeWrite>> =>
  runHomes(
    caller,
    Effect.gen(function* () {
      const by = yield* writer({ requestId: randomUUID(), caller, readOnly: false });
      const edit = yield* editAt(file, bytes, expectedSha256);
      const [write] = yield* (yield* HomesService).apply([edit], by);
      return write!;
    }),
  );

/** File first: save, then `then`; a failing `then` undoes the save and says what was restored. */
export const applyHomeThen = <A>(
  file: HomeFileAt,
  bytes: Uint8Array | string,
  expectedSha256: string | null,
  caller: Caller,
  then: () => Promise<A>,
  thenRefused: (error: unknown) => Refused,
): Promise<HomeOutcome<{ readonly write: HomeWrite; readonly result: A }>> =>
  runHomes(
    caller,
    Effect.gen(function* () {
      const by = yield* writer({ requestId: randomUUID(), caller, readOnly: false });
      const edit = yield* editAt(file, bytes, expectedSha256);
      const { writes, result } = yield* (yield* HomesService).applyThen(
        [edit],
        Effect.tryPromise({ try: then, catch: thenRefused }),
        by,
      );
      return { write: writes[0]!, result };
    }),
  );

/** Undo write `seq` as `caller`. */
export const undoHome = (seq: number, caller: Caller) =>
  runHomes(
    caller,
    Effect.gen(function* () {
      const by = yield* writer({ requestId: randomUUID(), caller, readOnly: false });
      return yield* (yield* HomesService).undo(seq, by);
    }),
  );

/** One `home_write` row as the Timeline shows it. */
export type HomeWriteRecord = HomeWrite & {
  readonly by: Caller;
  readonly undoOfSeq: number | null;
};

/** Every applied home write in `seq` order, with its author. */
export const homeWriteLog = (): Promise<readonly HomeWriteRecord[]> =>
  // effect-edge: island, phase 5
  homesRuntime().runPromise(
    Effect.gen(function* () {
      const db = yield* AuthorityDb;
      return yield* db.read((d) => d.select().from(homeWrite).orderBy(homeWrite.seq).all());
    }).pipe(
      Effect.orDie,
      Effect.map((rows) =>
        rows
          .filter((row) => row.state === "applied")
          .map((row) => ({
            seq: row.seq,
            at: { tier: row.tier as HomeTier, homeId: row.homeId, relPath: row.relPath },
            sha256: row.sha256 as Sha256 | null,
            priorSha256: row.priorSha256 as Sha256 | null,
            atMs: row.atMs,
            undoneBySeq: row.undoneBySeq,
            undoOfSeq: row.undoOfSeq,
            by: JSON.parse(row.byJson) as Caller,
          })),
      ),
    ),
  );
