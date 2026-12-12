/**
 * The desktop door onto `@pe/host-core`'s `HomesService` (ADR 0072 seam 5), the one way Settings
 * and Pod member saves, their undo and Aperture's file-first save reach a home. The core lands
 * blob, then the `home_write` row, then the file through the desktop `ContentStore` (temp file,
 * fsync, rename: on a first save too), and retracts the row when the file step fails. This module
 * only turns the app's `(tier, home root, file)` into a logical address and runs the core's
 * effects; nothing it records names an OS path.
 */
import { isAbsolute, relative, sep } from "node:path";
import type { Caller } from "@pe/host-contracts/agent";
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
  type Writer,
} from "@pe/host-core";
import { homeWrite } from "@pe/host-core/homes";
import { Cause, Context, Effect, Exit, Layer, ManagedRuntime, Option } from "effect";
import { desktopHostLayer } from "./compose.ts";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { homeIdOf } from "./home-file-kind.ts";
import { EMPTY_SDK_DISCOVERY } from "./local/revit-discovery.ts";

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
    const homeId = homeIdOf(tier, root);
    if (!homes.some((home) => home.tier === tier && home.homeId === homeId))
      return yield* refused(
        "home.conflict",
        409,
        `The ${tier} home changed since it was read. Nothing was written.`,
      );
    return { tier, homeId, relPath: under.split(sep).join("/") } satisfies ContentAddress;
  });

export type HomesServices = HomesService | ContentStore | AuthorityDb | RunRegistry;

let boundContext: Context.Context<HomesServices> | undefined;
let standaloneRuntime:
  | {
      readonly key: string;
      readonly runtime: ManagedRuntime.ManagedRuntime<HomesServices, never>;
    }
  | undefined;

/**
 * Bind the booted host's single `@pe/host-core` service context so Promise-shaped home doors
 * (`tiered-settings.ts`, `settings.ts`) share the host's live `HomesService` and `RunRegistry`.
 */
export function bindHomesServices(context: Context.Context<HomesServices> | undefined): () => void {
  const previous = boundContext;
  boundContext = context;
  return () => {
    if (boundContext === context) boundContext = previous;
  };
}

function homesLayerFor(config: DesktopHostConfigValue): Layer.Layer<HomesServices> {
  return desktopHostLayer(config, {
    ports: {
      revitTransport: { discover: EMPTY_SDK_DISCOVERY },
    },
  });
}

function resolveHomesRunner(): {
  readonly runPromiseExit: <A, E>(
    effect: Effect.Effect<A, E, HomesServices>,
  ) => Promise<Exit.Exit<A, E>>;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E, HomesServices>) => Promise<A>;
} {
  if (boundContext) {
    const context = boundContext;
    return {
      // effect-edge: island, phase 5
      runPromiseExit: (effect) => Effect.runPromiseExit(Effect.provideContext(effect, context)),
      // effect-edge: island, phase 5
      runPromise: (effect) => Effect.runPromise(Effect.provideContext(effect, context)),
    };
  }
  const config = resolveDesktopHostConfig();
  const key = `${config.lane}\0${config.serviceName}\0${config.rootPath}`;
  if (!standaloneRuntime || standaloneRuntime.key !== key) {
    const prior = standaloneRuntime?.runtime;
    if (prior) void prior.dispose().catch(() => {});
    standaloneRuntime = {
      key,
      runtime: ManagedRuntime.make(homesLayerFor(config)),
    };
  }
  return standaloneRuntime.runtime;
}

export type HomeOutcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly refused: Refused };

/** Runs one Homes effect under the caller's real `RequestIdentity` (never mints `readOnly: false`). */
export async function runHomes<A>(
  identity: RequestIdentityValue,
  effect: Effect.Effect<A, Refused, HomesServices | RequestIdentity>,
): Promise<HomeOutcome<A>> {
  // effect-edge: island, phase 5
  const exit = await resolveHomesRunner().runPromiseExit(
    Effect.provideService(effect, RequestIdentity, identity),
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

/** Effect-native save through `HomesService.apply` using an already-minted `Writer`. */
export const applyHomeWithWriter = (
  file: HomeFileAt,
  bytes: Uint8Array | string,
  expectedSha256: string | null,
  by: Writer,
): Effect.Effect<HomeWrite, Refused, HomesService | ContentStore> =>
  Effect.gen(function* () {
    const edit = yield* editAt(file, bytes, expectedSha256);
    const [write] = yield* (yield* HomesService).apply([edit], by);
    return write!;
  });

/** Effect-native file-first save through `HomesService.applyThen` using an already-minted `Writer`. */
export const applyHomeThenWithWriter = <A, R = never>(
  file: HomeFileAt,
  bytes: Uint8Array | string,
  expectedSha256: string | null,
  then: Effect.Effect<A, Refused, R>,
  by: Writer,
): Effect.Effect<
  { readonly write: HomeWrite; readonly result: A },
  Refused,
  HomesService | ContentStore | R
> =>
  Effect.gen(function* () {
    const edit = yield* editAt(file, bytes, expectedSha256);
    const { writes, result } = yield* (yield* HomesService).applyThen([edit], then, by);
    return { write: writes[0]!, result };
  });

/** Effect-native undo through `HomesService.undo` using an already-minted `Writer`. */
export const undoHomeWithWriter = (
  seq: number,
  by: Writer,
): Effect.Effect<HomeWrite, Refused, HomesService> =>
  Effect.flatMap(HomesService, (homes) => homes.undo(seq, by));

/** Save one file through `HomesService.apply` under the caller's real `RequestIdentity`. */
export const applyHome = (
  file: HomeFileAt,
  bytes: Uint8Array | string,
  expectedSha256: string | null,
  identity: RequestIdentityValue,
): Promise<HomeOutcome<HomeWrite>> =>
  runHomes(
    identity,
    Effect.gen(function* () {
      const by = yield* writerFromContext;
      return yield* applyHomeWithWriter(file, bytes, expectedSha256, by);
    }),
  );

/** File first: save, then `then`; a failing `then` undoes the save and says what was restored. */
export const applyHomeThen = <A>(
  file: HomeFileAt,
  bytes: Uint8Array | string,
  expectedSha256: string | null,
  identity: RequestIdentityValue,
  then: () => Promise<A>,
  thenRefused: (error: unknown) => Refused,
): Promise<HomeOutcome<{ readonly write: HomeWrite; readonly result: A }>> =>
  runHomes(
    identity,
    Effect.gen(function* () {
      const by = yield* writerFromContext;
      return yield* applyHomeThenWithWriter(
        file,
        bytes,
        expectedSha256,
        Effect.tryPromise({ try: then, catch: thenRefused }),
        by,
      );
    }),
  );

/** Undo write `seq` under the caller's real `RequestIdentity`. */
export const undoHome = (seq: number, identity: RequestIdentityValue) =>
  runHomes(
    identity,
    Effect.gen(function* () {
      const by = yield* writerFromContext;
      return yield* undoHomeWithWriter(seq, by);
    }),
  );

/** One `home_write` row as the Timeline shows it. */
export type HomeWriteRecord = HomeWrite & {
  readonly by: Caller;
  readonly undoOfSeq: number | null;
};

/** Effect-native read of every applied home write in `seq` order, with its author. */
export const homeWriteLogEffect: Effect.Effect<readonly HomeWriteRecord[], never, AuthorityDb> =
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
  );

/** Every applied home write in `seq` order, with its author. */
export const homeWriteLog = (): Promise<readonly HomeWriteRecord[]> =>
  // effect-edge: island, phase 5
  resolveHomesRunner().runPromise(homeWriteLogEffect);
