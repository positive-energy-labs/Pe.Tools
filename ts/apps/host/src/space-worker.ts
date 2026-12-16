/**
 * Experiment-only saved-model Space worker (J6 · Protect designing, measurement slice).
 *
 * Off by default (`PE_EXPERIMENT_SPACE_WORKER=1`), absent from product discovery and the operation
 * catalog, and leaves `adaptiveWork` and Families callers untouched. Acquires a saved, unmodified,
 * non-cloud copy in an auxiliary background Revit through SDK lifecycle CLI verbs, stamps captures
 * with the worker's own SDK basis, verifies correspondence before publishing through
 * `SpaceObservations.publish`, and measures every phase separately.
 */
import { type DocumentBasisRef } from "@pe/host-contracts/agent";
import { parsePeRevitEnvelope } from "@pe/host-contracts/node/pe-revit-cli";
import { productScratchPath } from "@pe/host-contracts/node/service-identity";
import {
  docCloseArgv,
  docOpenArgv,
  sessionListArgv,
  sessionStartArgv,
  sessionStopArgv,
  type DocOpResult,
  type SessionListResult,
  type SessionStartResult,
} from "@pe/host-contracts/pe-revit-contract";
import { RevitFleet, SpaceObservations, type Refused } from "@pe/host-core";
import { Context, Effect, Layer } from "effect";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { freemem } from "node:os";
import { join } from "node:path";
import { DesktopHostConfig } from "./desktop-config.ts";
import { fleetResolveSession } from "./fleet-helpers.ts";
import { peRevitLaunchForConfig, runPeRevitCliWithConfig } from "./local/index.ts";
import { resolveStartProject } from "./session-route.ts";
import {
  SPACE_WORKER_EXPERIMENT_ENV,
  checkPrimaryWorkerEligibility,
  emptySpaceWorkerMeasurements,
  hasValidDocumentBasis,
  isSpaceWorkerExperimentEnabled,
  sameDocumentBasis,
  verifySpaceWorkerCorrespondence,
  type SpaceWorkerCorrespondence,
  type SpaceWorkerItemCapture,
  type SpaceWorkerItemMeasurement,
  type SpaceWorkerMeasurements,
  type SpaceWorkerPorts,
  type SpaceWorkerPublishedObservation,
  type SpaceWorkerRequest,
  type SpaceWorkerRunResult,
  type SpaceWorkerScratchFolder,
  type SpaceWorkerTarget,
} from "./space-worker-correspondence.ts";

const sessionObservationPid = (obs: SessionListResult["sessions"][number]): number | null =>
  "process" in obs && obs.process && typeof obs.process.pid === "number" ? obs.process.pid : null;

const defaultWaitProcessGone = (
  sdk: SpaceWorkerPorts["sdk"],
  pid: number,
  sdkSessionId: string,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 120; attempt++) {
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      if (!alive) {
        const listed = yield* sdk<SessionListResult>(sessionListArgv({ id: sdkSessionId })).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (!(listed?.sessions?.some((s) => sessionObservationPid(s) === pid) ?? false)) return;
      }
      yield* Effect.sleep("50 millis");
    }
  });

export class SpaceWorker extends Context.Service<
  SpaceWorker,
  {
    readonly enabled: boolean;
    readonly acquire: (
      request: SpaceWorkerRequest,
    ) => Effect.Effect<SpaceWorkerRunResult, Error | Refused>;
  }
>()("pe/SpaceWorker") {}

const makeSpaceWorker = (
  ports: SpaceWorkerPorts,
): Effect.Effect<SpaceWorker["Service"], never, SpaceObservations> =>
  Effect.gen(function* () {
    const observations = yield* SpaceObservations;
    const now = ports.now ?? Date.now;
    const attachTimeoutMs = ports.attachTimeoutMs ?? 15_000;
    const attachPollMs = ports.attachPollMs ?? 250;

    const acquire = Effect.fn("SpaceWorker.acquire")(function* (
      request: SpaceWorkerRequest,
    ): Effect.fn.Return<SpaceWorkerRunResult, Error | Refused> {
      const hostFreeBytesStart = freemem();
      if (!ports.enabled) {
        return {
          status: "disabled",
          reason: `Experiment switch ${SPACE_WORKER_EXPERIMENT_ENV} is off.`,
          published: [],
          correspondence: null,
          measurements: emptySpaceWorkerMeasurements(request, hostFreeBytesStart),
        };
      }

      const ineligible = checkPrimaryWorkerEligibility(
        request.primary,
        new Date(now()).toISOString(),
      );
      if (ineligible) {
        return {
          status: "refused",
          reason: ineligible.reason,
          published: [],
          correspondence: ineligible,
          measurements: emptySpaceWorkerMeasurements(request, hostFreeBytesStart),
        };
      }

      const workerId = `space-${randomUUID().slice(0, 18)}`;
      let workerStarted = false;
      let workerPid: number | null = null;
      let workerOpenId: string | null = null;
      let folder: SpaceWorkerScratchFolder | null = null;
      const m = {
        workerStartupMs: null as number | null,
        copyMs: null as number | null,
        detachedOpenMs: null as number | null,
        bridgeAttachMs: null as number | null,
        revisionCheckMs: null as number | null,
        linkCheckMs: null as number | null,
        changesSinceCheckMs: null as number | null,
        workerDocCloseMs: null as number | null,
        workerProcessStopMs: null as number | null,
        cancelToGoneMs: null as number | null,
        workerBeforeCloseBytes: null as number | null,
        workerAfterDocCloseBytes: null as number | null,
        workerAfterStopBytes: null as number | null,
        hostFreeBytesAfterDocClose: null as number | null,
        hostFreeBytesAfterStop: null as number | null,
      };
      const items: SpaceWorkerItemMeasurement[] = [];

      const snapshotMeasurements = (): SpaceWorkerMeasurements => ({
        workerStartupMs: m.workerStartupMs,
        copyMs: m.copyMs,
        detachedOpenMs: m.detachedOpenMs,
        copyAndOpenMs:
          m.copyMs !== null && m.detachedOpenMs !== null ? m.copyMs + m.detachedOpenMs : null,
        bridgeAttachMs: m.bridgeAttachMs,
        revisionCheckMs: m.revisionCheckMs,
        linkCheckMs: m.linkCheckMs,
        changesSinceCheckMs: m.changesSinceCheckMs,
        items,
        workerDocCloseMs: m.workerDocCloseMs,
        workerProcessStopMs: m.workerProcessStopMs,
        cancelToGoneMs: m.cancelToGoneMs,
        memory: {
          workerBeforeCloseBytes: m.workerBeforeCloseBytes,
          workerAfterDocCloseBytes: m.workerAfterDocCloseBytes,
          workerAfterStopBytes: m.workerAfterStopBytes,
          hostFreeBytesStart,
          hostFreeBytesAfterDocClose: m.hostFreeBytesAfterDocClose,
          hostFreeBytesAfterStop: m.hostFreeBytesAfterStop,
          primarySceneMemory: request.primarySceneMemory ?? null,
        },
        primaryStall: request.primaryStall ?? {
          longestApiHoldMs: null,
          cumulativeApiHoldMs: null,
          foregroundLatencyMs: [],
        },
      });

      const waitGone = (pid: number | null) =>
        pid === null
          ? Effect.void
          : ports.waitProcessGone
            ? ports.waitProcessGone(pid, workerId)
            : defaultWaitProcessGone(ports.sdk, pid, workerId);

      const stopProcess = (closeDocFirst: boolean) =>
        Effect.gen(function* () {
          if (!workerStarted) return;
          if (closeDocFirst && workerOpenId) {
            if (workerPid !== null && ports.sampleProcessMemoryBytes)
              m.workerBeforeCloseBytes = yield* ports.sampleProcessMemoryBytes(workerPid);
            const closeStart = now();
            yield* ports
              .sdk<DocOpResult>(
                docCloseArgv({
                  id: workerId,
                  doc: workerOpenId,
                  unsaved: "discard",
                  requestId: randomUUID(),
                }),
              )
              .pipe(Effect.ignore);
            m.workerDocCloseMs = now() - closeStart;
            workerOpenId = null;
            if (workerPid !== null && ports.sampleProcessMemoryBytes)
              m.workerAfterDocCloseBytes = yield* ports.sampleProcessMemoryBytes(workerPid);
            m.hostFreeBytesAfterDocClose = freemem();
          }
          const stopStart = now();
          yield* ports
            .sdk(
              sessionStopArgv({
                id: workerId,
                unsaved: "discard",
                force: true,
                requestId: randomUUID(),
              }),
            )
            .pipe(Effect.ignore);
          yield* waitGone(workerPid);
          m.workerProcessStopMs = now() - stopStart;
          workerStarted = false;
          m.workerAfterStopBytes = 0;
          m.hostFreeBytesAfterStop = freemem();
        });

      const controller = new AbortController();
      let cancelRequestedAt: number | null = null;
      const onExternalAbort = () => {
        cancelRequestedAt ??= now();
        controller.abort();
      };
      if (request.signal) {
        if (request.signal.aborted) onExternalAbort();
        else request.signal.addEventListener("abort", onExternalAbort, { once: true });
      }

      const cancelled = (reason: string, correspondence: SpaceWorkerCorrespondence | null) =>
        Effect.gen(function* () {
          yield* stopProcess(false);
          m.cancelToGoneMs = now() - (cancelRequestedAt ?? now());
          return {
            status: "cancelled" as const,
            reason,
            published: [] as SpaceWorkerPublishedObservation[],
            correspondence,
            measurements: snapshotMeasurements(),
          };
        });

      const runBody = Effect.gen(function* () {
        if (controller.signal.aborted)
          return yield* cancelled("Cancelled before worker start.", null);

        const startArgs = {
          id: workerId,
          year: request.primary.revitVersion ?? 2025,
          background: true,
          ...ports.workerLaunch,
        };
        const startupStart = now();
        yield* ports.sdk(sessionStartArgv({ ...startArgs, plan: true }));
        workerStarted = true;
        const launched = yield* ports.sdk<SessionStartResult>(
          sessionStartArgv({ ...startArgs, requestId: randomUUID() }),
        );
        workerPid =
          launched.session &&
          "process" in launched.session &&
          typeof launched.session.process?.pid === "number"
            ? launched.session.process.pid
            : null;
        if (launched.phase !== "ready")
          return yield* Effect.fail(new Error("Worker Revit did not become ready."));
        m.workerStartupMs = now() - startupStart;
        if (controller.signal.aborted)
          return yield* cancelled("Cancelled after worker startup.", null);

        const copyStart = now();
        folder = yield* Effect.tryPromise({
          try: () => ports.scratch(),
          catch: (e) => (e instanceof Error ? e : new Error(String(e))),
        });
        const scratchFile = yield* Effect.tryPromise({
          try: () => folder!.copy(request.primary.copyPath!, workerId),
          catch: (e) => (e instanceof Error ? e : new Error(String(e))),
        });
        m.copyMs = now() - copyStart;

        const openStart = now();
        const opened = yield* ports.sdk<DocOpResult>(
          docOpenArgv({
            id: workerId,
            source: scratchFile,
            detach: request.primary.isWorkshared === true,
            window: "headless",
            links: "allow",
            requestId: randomUUID(),
            deadline: "4m",
          }),
        );
        m.detachedOpenMs = now() - openStart;
        workerOpenId = opened.document?.openId ?? null;
        if (!workerOpenId)
          return yield* Effect.fail(new Error("Worker document has no SDK openId."));

        const attachStart = now();
        let target: SpaceWorkerTarget | undefined;
        while (now() <= attachStart + attachTimeoutMs && !controller.signal.aborted) {
          target = yield* ports.workerDocument(workerId, workerOpenId);
          if (target) break;
          yield* Effect.sleep(`${attachPollMs} millis`);
        }
        m.bridgeAttachMs = now() - attachStart;
        if (controller.signal.aborted)
          return yield* cancelled("Cancelled during bridge attach.", null);
        if (!target)
          return yield* Effect.fail(new Error("Worker's product bridge did not attach."));
        if (target.pid !== null) workerPid = target.pid;

        const revStart = now();
        const workerFingerprint = yield* ports.readWorkerFingerprint(target, request.primary);
        m.revisionCheckMs = now() - revStart;

        const linkStart = now();
        const preCheck = verifySpaceWorkerCorrespondence(
          request.primary,
          workerFingerprint,
          {
            complete: true,
            intersectingChange: false,
            copyBasis: request.primary.basis,
            currentBasis: request.primary.basis,
          },
          new Date(now()).toISOString(),
        );
        m.linkCheckMs = now() - linkStart;
        if (preCheck.kind === "gap") {
          yield* stopProcess(true);
          return {
            status: "gap" as const,
            reason: preCheck.reason,
            published: [],
            correspondence: preCheck,
            measurements: snapshotMeasurements(),
          };
        }

        const capturedItems: SpaceWorkerItemCapture[] = [];
        for (const item of request.items) {
          if (controller.signal.aborted)
            return yield* cancelled(`Cancelled before item ${item.id}.`, preCheck);
          const itemStart = now();
          const result = yield* ports
            .acquireItem(target, item, controller.signal)
            .pipe(
              Effect.catch((error) =>
                controller.signal.aborted ? Effect.succeed(null) : Effect.fail(error),
              ),
            );
          if (controller.signal.aborted || result === null)
            return yield* cancelled(`Cancelled during in-flight item ${item.id}.`, preCheck);
          items.push({
            id: item.id,
            elapsedMs: now() - itemStart,
            ...(result.work !== undefined ? { work: result.work } : {}),
          });
          capturedItems.push(result);
        }

        const acquiredUniqueIds = [...new Set(capturedItems.flatMap((c) => c.acquiredUniqueIds))];
        const changesStart = now();
        const primaryChanges = yield* ports.checkPrimaryChangesSince(
          request.primary,
          acquiredUniqueIds,
        );
        m.changesSinceCheckMs = now() - changesStart;

        const finalCorrespondence = verifySpaceWorkerCorrespondence(
          request.primary,
          workerFingerprint,
          primaryChanges,
          new Date(now()).toISOString(),
        );
        if (finalCorrespondence.kind === "gap") {
          yield* stopProcess(true);
          return {
            status: "gap" as const,
            reason: finalCorrespondence.reason,
            published: [],
            correspondence: finalCorrespondence,
            measurements: snapshotMeasurements(),
          };
        }

        const published: SpaceWorkerPublishedObservation[] = [];
        for (const item of capturedItems) {
          const manifestHost = (item.capture.manifest as { host?: DocumentBasisRef } | null)?.host;
          if (
            !hasValidDocumentBasis(manifestHost) ||
            !sameDocumentBasis(manifestHost, workerFingerprint.basis)
          ) {
            const spoofGap: SpaceWorkerCorrespondence = {
              kind: "gap",
              code: "worker-basis-spoofed",
              reason: "Worker capture manifest was not stamped with the worker's own SDK basis.",
              evaluatedAt: new Date(now()).toISOString(),
              primaryBasis: request.primary.basis,
              workerBasis: workerFingerprint.basis,
              mismatchedLinkUniqueIds: [],
            };
            yield* stopProcess(true);
            return {
              status: "gap" as const,
              reason: spoofGap.reason,
              published,
              correspondence: spoofGap,
              measurements: snapshotMeasurements(),
            };
          }

          const out = yield* observations
            .publish(item.capture, {
              standing: "current",
              stillCurrent: (host) =>
                sameDocumentBasis(host, workerFingerprint.basis) &&
                primaryChanges.complete &&
                !primaryChanges.intersectingChange &&
                !controller.signal.aborted,
              onStale: "refuse",
            })
            .pipe(
              Effect.map((ok) => ({ ok: true as const, value: ok })),
              Effect.catchIf(
                (err) => err.problem === "space.stale",
                (err) => Effect.succeed({ ok: false as const, message: err.message }),
              ),
            );

          if (!out.ok) {
            const staleGap: SpaceWorkerCorrespondence = {
              kind: "gap",
              code: "primary-changed-since-copy",
              reason: out.message,
              evaluatedAt: new Date(now()).toISOString(),
              primaryBasis: request.primary.basis,
              workerBasis: workerFingerprint.basis,
              mismatchedLinkUniqueIds: [],
            };
            yield* stopProcess(true);
            return {
              status: "gap" as const,
              reason: staleGap.reason,
              published,
              correspondence: staleGap,
              measurements: snapshotMeasurements(),
            };
          }

          published.push({
            observationId: out.value.record.observationId,
            standing: out.value.record.standing,
            created: out.value.created,
            workerBasis: workerFingerprint.basis,
            primaryCopyBasis: request.primary.basis,
          });
        }

        yield* stopProcess(true);
        return {
          status: "published" as const,
          reason: null,
          published,
          correspondence: finalCorrespondence,
          measurements: snapshotMeasurements(),
        };
      });

      return yield* runBody.pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            if (request.signal) request.signal.removeEventListener("abort", onExternalAbort);
            if (workerStarted) yield* stopProcess(false);
            if (folder) {
              const dir = folder;
              folder = null;
              yield* Effect.tryPromise({ try: () => dir.remove(), catch: () => undefined }).pipe(
                Effect.ignore,
              );
            }
          }),
        ),
      );
    });

    return SpaceWorker.of({ enabled: ports.enabled, acquire });
  });

export const spaceWorkerLayer = (
  ports: SpaceWorkerPorts,
): Layer.Layer<SpaceWorker, never, SpaceObservations> =>
  Layer.effect(SpaceWorker, makeSpaceWorker(ports));

/**
 * Desktop host wiring for the experiment-only Space worker.
 * Off by default (`PE_EXPERIMENT_SPACE_WORKER=1`), never exposed in product discovery or catalog.
 */
export const desktopSpaceWorkerLayer: Layer.Layer<
  SpaceWorker,
  never,
  DesktopHostConfig | RevitFleet | SpaceObservations
> = Layer.effect(
  SpaceWorker,
  Effect.gen(function* () {
    const config = yield* DesktopHostConfig;
    const fleet = yield* RevitFleet;
    const launch = peRevitLaunchForConfig(config);
    const scratch = productScratchPath(config.rootPath);
    const ports: SpaceWorkerPorts = {
      enabled: isSpaceWorkerExperimentEnabled(),
      sdk: <T>(args: string[]) =>
        runPeRevitCliWithConfig(config, args).pipe(
          Effect.flatMap((raw) =>
            Effect.try({
              try: () => {
                const envelope = parsePeRevitEnvelope<T>(raw, args, launch);
                if (envelope.exitCode !== 0)
                  throw Error(envelope.diagnostics.map((d) => `${d.code}: ${d.detail}`).join("; "));
                return envelope.result!;
              },
              catch: (error) => (error instanceof Error ? error : Error(String(error))),
            }),
          ),
        ),
      workerLaunch: {
        snapshot: config.lane === "dev",
        project: resolveStartProject(config.lane, config.sourceRoot),
      },
      scratch: async () => {
        await mkdir(scratch, { recursive: true });
        const folder = await mkdtemp(join(scratch, "space-worker-"));
        return {
          copy: async (source, workerId) => {
            const file = join(folder, `${workerId}.rvt`);
            await copyFile(source, file);
            return file;
          },
          remove: () => rm(folder, { recursive: true, force: true }),
        };
      },
      workerDocument: (sdkSession, openId) =>
        fleetResolveSession(fleet, { session: { id: sdkSession } }).pipe(
          Effect.map((attached) => {
            const matches = attached.documents.filter((doc) => doc.act.fence.openId === openId);
            const match = matches.length === 1 ? matches[0] : undefined;
            return match
              ? {
                  sessionId: attached.sessionId,
                  openId,
                  pid: attached.processId,
                  key: match.act.key,
                  fence: match.act.fence,
                }
              : undefined;
          }),
          Effect.orElseSucceed(() => undefined),
        ),
      readWorkerFingerprint: () =>
        Effect.fail(
          new Error(
            "Experiment-only Space worker requires a measurement harness fingerprint adapter (no catalog op before gate passes).",
          ),
        ),
      checkPrimaryChangesSince: () =>
        Effect.fail(
          new Error(
            "Experiment-only Space worker requires a measurement harness ChangesSince adapter (no catalog op before gate passes).",
          ),
        ),
      acquireItem: () =>
        Effect.fail(
          new Error(
            "Experiment-only Space worker requires a measurement harness capture adapter (no catalog op before gate passes).",
          ),
        ),
    };
    return yield* makeSpaceWorker(ports);
  }),
);
