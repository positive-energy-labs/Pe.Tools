/**
 * The detached rehearsal worker (ADR 0075, J9; J1 arm 5): one background Revit holding a copy of
 * one model, so a rehearsal that may not run in place never touches the person's session.
 *
 * `cold → warming → warm → busy → warm`. An op abandoned while still running, or a later op refused
 * `op.queue-unresponsive`, means the API thread is blocked by work `op cancel` cannot preempt: the
 * worker is `wedged`, and its only way out is a forced stop (`recycling → cold`). A worker whose
 * Revit died under an op is recycled the same way, never returned to `warm`. Nothing is ever
 * dispatched to a wedged or recycling worker. A warm worker whose `op run` the SDK refuses before
 * dispatch (its Revit died while idle, or its session is not the one warmed) is not warm either:
 * it is cleared by force and starts cold. Every `pe-revit` reply is classified by the one SDK
 * classifier owner (`sdk-cli-step.ts`); nothing here reads an envelope's diagnostics.
 *
 * Every way out lands at rest (`cold`, `warm` or `wedged`): a caller interrupted while the worker
 * warms, runs or recycles leaves a Revit nobody knows the state of, so it is stopped by force
 * before the lock is released. Host shutdown first interrupts the op in flight (so it lands at
 * rest through that same path), then, holding the lock, stops a worker that is not cold.
 */
import {
  docOpenArgv,
  opResultArgv,
  opRunArgv,
  sessionStartArgv,
  sessionStopArgv,
} from "@pe/host-contracts/pe-revit-contract";
import { Refused } from "@pe/host-core";
import {
  sameSavedFile,
  savedFileIdentitySchema,
  type SavedFileIdentity,
} from "@pe/host-core/rehearsal";
import { Context, Deferred, Effect, Layer, Ref, Semaphore } from "effect";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  classifySdkEnvelope,
  classifySdkOpState,
  SDK_REQUEST_ID,
  sdkEnvelope,
  type SdkCliLaunchConfig,
  type SdkEnvelopeShape,
  type SdkOpRead,
} from "./sdk-cli-step.ts";
import type { DesktopHostConfigValue } from "../desktop-config.ts";

export type WorkerPhase = "cold" | "warming" | "warm" | "busy" | "wedged" | "recycling";
type WorkerEvent =
  | "warm"
  | "warmed"
  | "aborted"
  | "dispatch"
  | "settled"
  | "refresh"
  | "wedge"
  | "recycled"
  | "interrupted";

/** Every legal move; anything else is a defect in the supervisor, never a silent reuse. */
const NEXT: Record<WorkerPhase, Partial<Record<WorkerEvent, WorkerPhase>>> = {
  cold: { warm: "warming" },
  warming: { warmed: "warm", aborted: "cold", wedge: "wedged", interrupted: "recycling" },
  warm: { dispatch: "busy", refresh: "recycling" },
  busy: { settled: "warm", wedge: "wedged", interrupted: "recycling" },
  wedged: { warm: "recycling" },
  recycling: { recycled: "cold", wedge: "wedged", interrupted: "recycling" },
};
export const nextPhase = (phase: WorkerPhase, event: WorkerEvent): WorkerPhase | null =>
  NEXT[phase][event] ?? null;

/** Stands in for the body file path in `op run` argv; the CLI port writes the file. */
const WORKER_BODY = "<body-file>";

/** The `pe-revit` CLI as the worker uses it: one envelope per argv, a body staged as a file. */
export class RehearsalWorkerCli extends Context.Service<
  RehearsalWorkerCli,
  {
    readonly envelope: (
      args: ReadonlyArray<string>,
      body?: unknown,
    ) => Effect.Effect<SdkEnvelopeShape<unknown>, Error>;
  }
>()("pe/RehearsalWorkerCli") {}

/**
 * The real CLI: `pe-revit` through the desktop launch config. A body travels as a file in the
 * host's own state folder, removed once the verb returns.
 */
export const rehearsalWorkerCliLayer = (
  config: SdkCliLaunchConfig & Pick<DesktopHostConfigValue, "stateTree" | "serviceName">,
) =>
  Layer.succeed(
    RehearsalWorkerCli,
    RehearsalWorkerCli.of({
      envelope: (args, body) =>
        body === undefined
          ? sdkEnvelope(config, args)
          : Effect.acquireUseRelease(
              Effect.sync(() => {
                const root = config.stateTree().directory("host", config.serviceName, "rehearsal");
                mkdirSync(root.path, { recursive: true });
                return mkdtempSync(join(root.path, "body-"));
              }),
              (dir) => {
                const file = join(dir, "body.json");
                writeFileSync(file, JSON.stringify(body));
                return sdkEnvelope(
                  config,
                  args.map((arg) => (arg === WORKER_BODY ? file : arg)),
                );
              },
              (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
            ),
    }),
  );

/**
 * Computes the immutable saved-file identity (path + Revit year + size + mtime + SHA-256 of bytes)
 * on the host filesystem before a detached worker opens or reuses a copy. Refuses cleanly when
 * the file is missing, non-regular, or unreadable so no detached run answers from an unproven file.
 */
export const readSavedFileIdentity = (
  path: string,
  year: number,
): Effect.Effect<SavedFileIdentity, Refused> =>
  Effect.tryPromise({
    try: async () => {
      const info = await stat(path);
      if (!info.isFile()) {
        throw new Error(`'${path}' is not a regular file.`);
      }
      const hash = createHash("sha256");
      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(path);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("end", resolve);
        stream.on("error", reject);
      });
      return savedFileIdentitySchema.parse({
        path,
        year,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
        sha256: hash.digest("hex"),
      });
    },
    catch: (error) =>
      refused(
        "rehearsal.worker-basis-unresolved",
        409,
        `Cannot verify saved model identity for '${path}': ${error instanceof Error ? error.message : String(error)}.`,
      ),
  });

export interface WorkerJob {
  /** Immutable saved-file identity of the model copy the worker opens (detached) and its Revit year. */
  readonly basis: SavedFileIdentity;
  readonly key: string;
  readonly body: unknown;
}

export class RehearsalWorker extends Context.Service<
  RehearsalWorker,
  {
    readonly phase: Effect.Effect<WorkerPhase>;
    readonly basis: Effect.Effect<SavedFileIdentity | null>;
    /** The op's response, or a refusal naming why the worker could not (or can no longer) run it. */
    readonly run: (job: WorkerJob) => Effect.Effect<unknown, Refused>;
  }
>()("pe/RehearsalWorker") {}

const WORKER_ID = "pe-rehearsal-worker";
const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
type Classified = ReturnType<typeof classifySdkEnvelope>;
/** The op's own answer inside an SDK op response. */
const resultOf = (response: unknown) =>
  (response as { readonly result?: unknown } | null)?.result ?? null;

const makeRehearsalWorker = Effect.gen(function* () {
  const cli = yield* RehearsalWorkerCli;
  const state = yield* Ref.make<{ phase: WorkerPhase; basis: SavedFileIdentity | null }>({
    phase: "cold",
    basis: null,
  });
  const lock = yield* Semaphore.make(1);
  /** Done once the host shuts down: the op in flight is interrupted, and nothing new starts. */
  const closing = yield* Deferred.make<void>();
  const closed = refused(
    "rehearsal.worker-closed",
    503,
    "The host is shutting down; the rehearsal worker was stopped and runs nothing more.",
  );

  const move = (event: WorkerEvent, basis?: SavedFileIdentity | null) =>
    Ref.update(state, (current) => {
      const phase = nextPhase(current.phase, event);
      if (phase === null)
        throw new Error(`Rehearsal worker cannot ${event} while ${current.phase}`);
      return { phase, basis: phase === "cold" ? null : (basis ?? current.basis) };
    });

  /** One supervisor verb through the one classifier; a spawn failure is an unknown dispatch. */
  const step = (argv: ReadonlyArray<string>, body?: unknown) =>
    Effect.gen(function* () {
      const requestId = crypto.randomUUID();
      const args = argv.map((arg) => (arg === SDK_REQUEST_ID ? requestId : arg));
      const sent = yield* Effect.result(cli.envelope(args, body));
      const classified: Classified =
        sent._tag === "Failure"
          ? {
              kind: "unknown",
              status: 504,
              message: sent.failure.message,
              payload: null,
              dispatched: true,
            }
          : classifySdkEnvelope({ argv }, args, requestId, sent.success);
      return { requestId, classified };
    });

  /**
   * The forced stop, from `recycling`. A stop that fails leaves it wedged, unless its Revit is
   * already known dead (`gone`): then nothing is left running to leak.
   */
  const stopByForce = (gone: boolean) =>
    Effect.gen(function* () {
      const { classified } = yield* step(
        sessionStopArgv({
          id: WORKER_ID,
          force: true,
          unsaved: "discard",
          requestId: SDK_REQUEST_ID,
        }),
      );
      if (classified.kind === "ok" || gone) {
        yield* move("recycled");
        return null;
      }
      yield* move("wedge");
      return classified.message;
    });

  /** The only exit from `wedged`. */
  const recycle = Effect.gen(function* () {
    yield* move("warm");
    const failed = yield* stopByForce(false);
    if (failed === null) return;
    return yield* refused(
      "rehearsal.worker-wedged",
      503,
      `The rehearsal worker is wedged and its forced stop did not settle: ${failed}`,
    );
  });

  /** Recycle a warm worker when the saved file at the same path changed on disk (or year changed). */
  const refresh = Effect.gen(function* () {
    yield* move("refresh");
    const failed = yield* stopByForce(false);
    if (failed === null) return;
    return yield* refused(
      "rehearsal.worker-wedged",
      503,
      `The rehearsal worker held an outdated save and its forced stop did not settle: ${failed}`,
    );
  });

  /** A worker whose Revit cannot take another op, cleared by force: it starts cold, never warm. */
  const clear = Effect.gen(function* () {
    yield* move("wedge");
    yield* move("warm");
    yield* stopByForce(true);
  });

  /** An interrupted caller's worker, warming, busy or recycling: stopped by force, left at rest. */
  const abandon = Effect.gen(function* () {
    const { phase } = yield* Ref.get(state);
    if (phase !== "warming" && phase !== "busy" && phase !== "recycling") return;
    yield* move("interrupted");
    yield* stopByForce(false);
  });

  const warm = (job: WorkerJob) =>
    Effect.gen(function* () {
      yield* move("warm", job.basis);
      for (const argv of [
        sessionStartArgv({
          id: WORKER_ID,
          year: job.basis.year,
          background: true,
          deadline: "5m",
          requestId: SDK_REQUEST_ID,
        }),
        docOpenArgv({
          id: WORKER_ID,
          source: job.basis.path,
          detach: true,
          wait: true,
          deadline: "5m",
          requestId: SDK_REQUEST_ID,
        }),
      ]) {
        const { classified } = yield* step(argv);
        if (classified.kind === "ok") continue;
        // Refused before anything started: still cold. Anything else may have left a Revit behind.
        if (classified.kind === "refused" && argv[0] === "session") {
          yield* move("aborted");
          return yield* refused("rehearsal.worker-unavailable", 409, classified.message);
        }
        yield* move("wedge");
        yield* recycle;
        return yield* refused(
          "rehearsal.worker-unavailable",
          503,
          `The rehearsal worker could not open ${job.basis.path}; it was recycled.`,
        );
      }
      yield* move("warmed");
    });

  /** The op's settled state, read back through the op-state classifier when the send was unsure. */
  const settle = (requestId: string, sent: Classified) =>
    Effect.gen(function* () {
      if (sent.kind !== "unknown") return sent;
      const read = yield* Effect.result(cli.envelope(opResultArgv({ requestId })));
      if (read._tag === "Failure")
        return { kind: "unknown", dispatched: true, message: read.failure.message } as const;
      return classifySdkOpState(requestId, read.success as SdkEnvelopeShape<SdkOpRead>);
    });

  const run = (job: WorkerJob) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (yield* Deferred.isDone(closing)) return yield* closed;
        const current = yield* Ref.get(state);
        if (current.phase === "wedged") yield* recycle;
        else if (current.phase === "warm") {
          if (current.basis === null || current.basis.path !== job.basis.path)
            return yield* refused(
              "rehearsal.worker-occupied",
              409,
              `The rehearsal worker holds ${current.basis?.path ?? "another model"}; one model at a time.`,
            );
          if (!sameSavedFile(current.basis, job.basis)) yield* refresh;
        }
        if ((yield* Ref.get(state)).phase === "cold") yield* warm(job);
        yield* move("dispatch");
        const { requestId, classified } = yield* step(
          opRunArgv({
            key: job.key,
            id: WORKER_ID,
            body: WORKER_BODY,
            requestId: SDK_REQUEST_ID,
            wait: true,
            deadline: "15m",
          }),
          job.body,
        );
        const outcome = yield* settle(requestId, classified);
        switch (outcome.kind) {
          // Both carry the op's response (`op run`'s value, `op result`'s response); the op's own
          // answer is its `result`.
          case "ok":
            yield* move("settled");
            return resultOf(outcome.value);
          case "succeeded":
            yield* move("settled");
            return resultOf(outcome.result);
          case "gone":
            // Its Revit died under the op: never warm again. Its session record is cleared by force.
            yield* clear;
            return yield* refused(
              "rehearsal.worker-failed",
              502,
              `${outcome.message} The worker will start cold.`,
            );
          case "refused":
            // Nothing ran: the SDK would not admit an op to the worker held warm, so whatever it
            // holds is not that warm Revit (it died while idle, or the session is not ours). Cleared
            // by force like a gone one; the next job warms a fresh one.
            yield* clear;
            return yield* refused(
              "rehearsal.worker-unavailable",
              503,
              `The rehearsal worker could not take the op (${outcome.message}); it was cleared and will start cold.`,
            );
          case "wedged":
          case "unknown":
            // Still running, or nobody knows: never reused. Recycle now, then refuse by name.
            yield* move("wedge");
            yield* recycle;
            return yield* refused(
              "rehearsal.worker-wedged",
              503,
              `The rehearsal op did not settle (${outcome.message}); the worker was stopped by force and will start cold.`,
            );
          case "terminal-error":
          case "failed":
          case "cancelled":
            yield* move("settled");
            return yield* refused(
              "rehearsal.worker-failed",
              502,
              `The rehearsal op ended ${outcome.kind}${"message" in outcome ? `: ${outcome.message}` : ""}.`,
            );
        }
      }).pipe(
        Effect.onInterrupt(() => abandon),
        // Shutdown wins the race: the op is interrupted (landing at rest), the caller refused.
        Effect.raceFirst(Effect.andThen(Deferred.await(closing), Effect.fail(closed))),
      ),
    );

  // Host shutdown: a worker that is not cold holds a background Revit; it is stopped, not orphaned.
  // The lock orders it after the op in flight, which `closing` has already interrupted.
  yield* Effect.addFinalizer(() =>
    Effect.andThen(
      Deferred.succeed(closing, undefined),
      lock.withPermits(1)(
        Effect.gen(function* () {
          const { phase } = yield* Ref.get(state);
          if (phase === "cold") return;
          yield* step(
            sessionStopArgv({
              id: WORKER_ID,
              force: true,
              unsaved: "discard",
              requestId: SDK_REQUEST_ID,
            }),
          );
          yield* Ref.set(state, { phase: "cold", basis: null });
        }),
      ),
    ),
  );

  return RehearsalWorker.of({
    phase: Effect.map(Ref.get(state), (s) => s.phase),
    basis: Effect.map(Ref.get(state), (s) => s.basis),
    run,
  });
});

/** Scoped: closing it (host shutdown) stops the worker's Revit. */
export const rehearsalWorkerLayer: Layer.Layer<RehearsalWorker, never, RehearsalWorkerCli> =
  Layer.effect(RehearsalWorker, makeRehearsalWorker);
