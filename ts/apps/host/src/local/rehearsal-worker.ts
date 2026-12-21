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

const WORKER_BODY = "<body-file>";

export class RehearsalWorkerCli extends Context.Service<
  RehearsalWorkerCli,
  {
    readonly envelope: (
      args: ReadonlyArray<string>,
      body?: unknown,
    ) => Effect.Effect<SdkEnvelopeShape<unknown>, Error>;
  }
>()("pe/RehearsalWorkerCli") {}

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
  readonly basis: SavedFileIdentity;
  readonly key: string;
  readonly body: unknown;
}

export class RehearsalWorker extends Context.Service<
  RehearsalWorker,
  {
    readonly phase: Effect.Effect<WorkerPhase>;
    readonly basis: Effect.Effect<SavedFileIdentity | null>;
    readonly run: (job: WorkerJob) => Effect.Effect<unknown, Refused>;
  }
>()("pe/RehearsalWorker") {}

const WORKER_ID = "pe-rehearsal-worker";
const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
type Classified = ReturnType<typeof classifySdkEnvelope>;
const resultOf = (response: unknown) =>
  (response as { readonly result?: unknown } | null)?.result ?? null;

const makeRehearsalWorker = Effect.gen(function* () {
  const cli = yield* RehearsalWorkerCli;
  const state = yield* Ref.make<{ phase: WorkerPhase; basis: SavedFileIdentity | null }>({
    phase: "cold",
    basis: null,
  });
  const lock = yield* Semaphore.make(1);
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

  const clear = Effect.gen(function* () {
    yield* move("wedge");
    yield* move("warm");
    yield* stopByForce(true);
  });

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
          case "ok":
            yield* move("settled");
            return resultOf(outcome.value);
          case "succeeded":
            yield* move("settled");
            return resultOf(outcome.result);
          case "gone":
            yield* clear;
            return yield* refused(
              "rehearsal.worker-failed",
              502,
              `${outcome.message} The worker will start cold.`,
            );
          case "refused":
            yield* clear;
            return yield* refused(
              "rehearsal.worker-unavailable",
              503,
              `The rehearsal worker could not take the op (${outcome.message}); it was cleared and will start cold.`,
            );
          case "wedged":
          case "unknown":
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
        Effect.raceFirst(Effect.andThen(Deferred.await(closing), Effect.fail(closed))),
      ),
    );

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

export const rehearsalWorkerLayer: Layer.Layer<RehearsalWorker, never, RehearsalWorkerCli> =
  Layer.effect(RehearsalWorker, makeRehearsalWorker);
