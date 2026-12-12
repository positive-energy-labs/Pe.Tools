import { Clock, Context, Effect, Layer, Semaphore } from "effect";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { z } from "zod";
import { read as readStoredFile, updateState, stateKind } from "@pe/host-contracts/node/kinds";
import { parsePeRevitEnvelope } from "@pe/host-contracts/node/pe-revit-cli";
import { join } from "node:path";
import { freemem } from "node:os";
import { productScratchPath } from "@pe/host-contracts/node/service-identity";
import {
  canonicalRouteInput,
  type AppliedFilter,
  type DocumentKey,
  type DocumentActTarget,
  type FamiliesObservation,
  type OpenFence,
  sameOpenFence,
  type WorkKey,
  workKey,
} from "@pe/host-contracts/agent";
import type { RevitMatrixLoadedFamilies } from "@pe/host-contracts/generated";
import {
  docOpenArgv,
  sessionStartArgv,
  sessionStopArgv,
  type SessionStartResult,
  type DocOpResult,
} from "@pe/host-contracts/pe-revit-contract";
import { HeavyReadCache, RevitFleet } from "@pe/host-core";
import { fleetRosterRow, type CommandFleet } from "@pe/host-internal/product";
import { adaptiveWork, type WorkExecutor } from "./adaptive-work.ts";
import {
  desktopCacheDir,
  DesktopHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { assertFresh, HostDocumentMarks, type DocumentMarks } from "./document-marks.ts";
import { fleetResolveSession, readFleet } from "./fleet-helpers.ts";
import { makeFamiliesHeavyStore } from "./heavy-read-stores.ts";
import { peRevitLaunchForConfig, runPeRevitCliWithConfig } from "./local/index.ts";
import { resolveStartProject } from "./session-route.ts";

type Matrix = RevitMatrixLoadedFamilies.Res.Response;
type Family = Matrix["families"][number];
type Source = NonNullable<Matrix["source"]>;
type Item = Source["families"][number];
type Sample = { ms: number; types: number };
type Costs = { startupMs: number; families: Record<string, Sample> };
/** Where one native read runs: the session whose roster row holds the key. */
type Target = { session: string; key: DocumentKey; fence?: OpenFence; named?: string };
type Run = {
  document: DocumentKey;
  work: WorkKey;
  cancelled: boolean;
  cancelNative: () => Promise<void>;
};
const OP = "revit.matrix.loaded-families";
const detail = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Reader = {
  config: DesktopHostConfigValue;
  fleet: RevitFleet["Service"];
  cache: HeavyReadCache["Service"];
  marks: DocumentMarks;
  /** Reads in flight; they are cancelled and forgotten when the layer's scope closes. */
  runs: Map<string, Run>;
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  /** The SDK serializes checkout lifecycle mutations; keep our own starts/stops in that order too. */
  lifecycle: <T>(operation: () => Promise<T>) => Promise<T>;
  sdk: <T>(args: string[]) => Promise<T>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

async function cancelFamiliesRead({ runs }: Reader, id: string, document: DocumentKey) {
  const run = runs.get(id);
  if (!run || run.document !== document)
    throw Error("This document has no running Families read with that id.");
  run.cancelled = true;
  await run.cancelNative();
}

interface ReadFamiliesOptions {
  readonly fleet?: CommandFleet;
  readonly cache?: HeavyReadCache["Service"];
  readonly readId: string;
  readonly work: WorkKey;
  readonly document: DocumentKey;
  readonly selection?: DocumentActTarget & { session?: string };
  readonly documentTitle?: string;
  readonly filter: AppliedFilter;
}

/** Host orchestration over the document-owned native reader. No Revit process is launched outside the SDK. */
async function readFamiliesProgressively(
  reader: Reader,
  options: ReadFamiliesOptions,
): Promise<FamiliesObservation> {
  const { readId, work, document, selection, filter, documentTitle } = options;
  const fleet = options.fleet ?? reader.fleet;
  const cache = options.cache ?? reader.cache;
  const store = makeFamiliesHeavyStore(cache, () => new Date(reader.now()).toISOString());
  const { config, runs, run: runEffect, lifecycle, sdk, now, sleep } = reader;
  if (
    runs.has(readId) ||
    [...runs.values()].some((r) => workKey(r.work) === workKey(work) || r.document === document)
  )
    throw Error("A Families read is already running for this Work.");
  const active = new Map<string, Target>();
  const run: Run = {
    document,
    work,
    cancelled: false,
    cancelNative: async () => {
      await Promise.allSettled(
        [...active].map(([requestId]) => runEffect(fleet.cancel(requestId))),
      );
    },
  };
  runs.set(readId, run);
  let home!: Target;
  const marks = reader.marks;
  const capturedAt = new Date(now()).toISOString();
  const records = new Map<string, Family>();
  const base = { work, document, documentTitle, filter, capturedAt };
  let total = 0,
    workers = 1,
    message: string | undefined;
  let publication = Promise.resolve();
  const result = (): Matrix => ({
    families: [...records.values()],
    issues: [],
    page: { totalCount: total, returnedCount: records.size, isTruncated: false },
  });
  let latest: FamiliesObservation | undefined;
  const publish = (state: "reading" | "failed" | "cancelled", phase: string) => {
    publication = publication.then(async () => {
      latest = await store.saveFamiliesProgress({
        ...base,
        result: result(),
        progress: {
          runId: readId,
          state,
          phase,
          completed: records.size,
          total,
          workers,
          ...(message ? { message } : {}),
        },
      });
    });
    return publication;
  };
  const invoke = async (
    target: Target,
    input: RevitMatrixLoadedFamilies.Req.Request,
  ): Promise<Matrix> => {
    assertFresh(marks, document, capturedAt);
    if (run.cancelled) throw Error("Families read cancelled.");
    const requestId = randomUUID();
    active.set(requestId, target);
    try {
      const value = await runEffect(
        readFleet<Matrix>(
          fleet,
          { session: target.session, key: target.key, fence: target.fence },
          OP,
          input,
          requestId,
        ),
      );
      assertFresh(marks, document, capturedAt);
      return value;
    } finally {
      active.delete(requestId);
    }
  };
  const costsFile = stateKind({
    schema: z.object({
      startupMs: z.number().min(1_000),
      families: z.record(z.string(), z.object({ ms: z.number(), types: z.number() })),
    }),
    place: () => "Family read timings",
    segments: () => ["families", "read-costs.json"],
  }).in(desktopCacheDir(config));
  let costs: Costs = { startupMs: 180_000, families: {} };
  const stored = readStoredFile(costsFile);
  if (stored.kind === "ok") costs = stored.value;
  const samples: Sample[] = [];
  let folder: Promise<string> | undefined;
  const costKey = (item: Item) => `${item.familyUniqueId}:${item.typeCount}`;
  const estimate = (item: Item) => {
    const known = costs.families[costKey(item)];
    if (known && Number.isFinite(known.ms) && known.ms >= 0) return known.ms;
    if (!samples.length) return 0;
    return (
      samples.reduce(
        (sum, s) => sum + s.ms * (0.5 + (0.5 * item.typeCount) / Math.max(1, s.types)),
        0,
      ) / samples.length
    );
  };
  try {
    await publish("reading", "Preparing families");
    const named = selection?.session;
    const roster = await runEffect(fleet.roster);
    const row = fleetRosterRow(roster, document, selection?.fence, named);
    if (!row) throw Error("This document is not open in exactly one Revit session.");
    if (selection && !sameOpenFence(row.act.fence, selection.fence))
      throw Error("The admitted Families document opening changed.");
    home = { session: row.sessionId, key: document, fence: selection?.fence, named };
    const prepared = await invoke(home, { filter, phase: "Prepare" });
    if (!prepared.source) throw Error("The connected Revit does not supply bounded family reads.");
    const source = prepared.source;
    total = source.families.length;
    const placed = new Map(source.families.map((f) => [f.familyUniqueId, f.placedInstanceCount]));
    const keep = (record: Family) =>
      records.set(record.familyUniqueId, {
        ...record,
        placedInstanceCount: placed.get(record.familyUniqueId) ?? 0,
      });
    for (const record of prepared.families) keep(record);
    message = source.copyRefusal ?? undefined;
    await publish("reading", "Reading families");
    const pending = source.families
      .filter((f) => !records.has(f.familyUniqueId))
      .sort((a, b) => b.typeCount - a.typeCount);
    const executor = (target: Target): WorkExecutor<Item, Matrix> => ({
      run: (item) => invoke(target, { filter, phase: "Extract", familyId: item.familyId }),
      dispose: async () => {},
    });
    await adaptiveWork({
      items: pending,
      primary: executor(home),
      cancelled: () => run.cancelled,
      cost: estimate,
      startupMs: () => costs.startupMs,
      canExpand: () =>
        !!source.copyPath &&
        freemem() > 5 * 1024 ** 3 &&
        (samples.length >= Math.min(3, pending.length) ||
          pending.every((f) => costs.families[costKey(f)])),
      warning: (error) => {
        if (run.cancelled) return;
        message = `Worker unavailable; continuing here. ${detail(error)}`;
      },
      completed: async (item, data) => {
        const record = data.families[0];
        if (!record || record.familyUniqueId !== item.familyUniqueId)
          throw Error("The worker returned another family's record.");
        keep(record);
        if (!data.cacheHit && data.elapsedMs != null) {
          const sample = { ms: data.elapsedMs, types: item.typeCount };
          samples.push(sample);
          costs.families[costKey(item)] = sample;
        }
        await publish("reading", "Reading families");
      },
      acquire: async (useful) => {
        const id = `families-${randomUUID().slice(0, 18)}`;
        const startedAt = now();
        let acquired = false;
        const stop = async () => {
          if (acquired) {
            await lifecycle(() =>
              sdk(
                sessionStopArgv({ id, unsaved: "discard", force: true, requestId: randomUUID() }),
              ),
            );
            acquired = false;
          }
        };
        try {
          const start = {
            id,
            year: Number(source.revitVersion),
            background: true,
            snapshot: config.lane === "dev",
            project: resolveStartProject(config.lane, config.sourceRoot),
          };
          const launched = await lifecycle(async () => {
            if (!useful()) return null;
            await sdk(sessionStartArgv({ ...start, plan: true }));
            acquired = true;
            return sdk<SessionStartResult>(sessionStartArgv({ ...start, requestId: randomUUID() }));
          });
          if (!launched) return null;
          if (launched.phase !== "ready") throw Error("Worker Revit did not become ready.");
          costs.startupMs = Math.max(costs.startupMs, now() - startedAt);
          if (!useful()) {
            await stop();
            return null;
          }
          folder ??= mkdir(productScratchPath(config.rootPath), { recursive: true }).then(() =>
            mkdtemp(join(productScratchPath(config.rootPath), "families-")),
          );
          const file = join(await folder, `${id}.rvt`);
          await copyFile(source.copyPath!, file);
          const opened = await sdk<DocOpResult>(
            docOpenArgv({
              id,
              source: file,
              detach: true,
              window: "headless",
              links: "allow",
              requestId: randomUUID(),
              deadline: new Date(Date.now() + 240_000).toISOString(),
            }),
          );
          const openId = opened.document?.openId;
          if (!openId) throw Error("Worker document has no SDK open id.");
          if (!useful()) {
            await stop();
            return null;
          }
          let target: Target | undefined;
          const deadline = now() + 15_000;
          do {
            const attached = await runEffect(
              fleetResolveSession(fleet, { sdkSession: id }).pipe(
                Effect.orElseSucceed(() => undefined),
              ),
            );
            const matchedDoc = attached?.documents.find((doc) => doc.act.fence.openId === openId);
            if (attached && matchedDoc) {
              target = {
                session: attached.sessionId,
                key: matchedDoc.act.key,
                fence: matchedDoc.act.fence,
              };
              break;
            }
            await sleep(250);
          } while (now() < deadline && useful());
          if (!target) throw Error("Worker's product bridge did not attach.");
          const check = await invoke(target, { filter, phase: "Prepare" });
          if (
            check.source?.version !== source.version ||
            canonicalRouteInput(
              check.source.families.map((f) => [f.familyId, f.familyUniqueId]),
            ) !== canonicalRouteInput(source.families.map((f) => [f.familyId, f.familyUniqueId]))
          )
            throw Error("Worker copy does not match the requested revision and families.");
          costs.startupMs = Math.max(1_000, costs.startupMs * 0.5 + (now() - startedAt) * 0.5);
          workers++;
          await publish("reading", "Reading families");
          return {
            ...executor(target),
            dispose: async () => {
              await stop();
              workers--;
            },
          };
        } catch (error) {
          await stop();
          throw error;
        }
      },
    });
    if (run.cancelled) {
      message = undefined;
      await publish("cancelled", "Cancelled");
      return latest!;
    }
    await publish("reading", "Collecting project values");
    const final = await invoke(home, {
      filter,
      budget: { maxEntries: total || 1, maxSamplesPerEntry: 1000 },
      snapshots: [...records.values()],
      includeTempPlacement: false,
    });
    if (run.cancelled) {
      message = undefined;
      await publish("cancelled", "Cancelled");
      return latest!;
    }
    const saved = await store.saveFamilies({
      ...base,
      result: final,
      progress: {
        runId: readId,
        state: "complete",
        phase: "Complete",
        completed: total,
        total,
        workers: 1,
      },
    });
    await store.clearFamiliesProgress(document, filter);
    return saved;
  } catch (error) {
    message = run.cancelled ? undefined : detail(error);
    await publish(
      run.cancelled ? "cancelled" : "failed",
      run.cancelled ? "Cancelled" : "Read failed",
    );
    return latest!;
  } finally {
    runs.delete(readId);
    await folder
      ?.then((dir) => rm(dir, { recursive: true, force: true }))
      .catch((error) => {
        console.error("families-reader: asynchronous operation failed", error);
      });
    try {
      updateState(costsFile, () => costs);
    } catch {
      // Costs only order the next read; a failed write loses nothing.
    }
  }
}

const makeFamiliesReader = Effect.gen(function* () {
  const config = yield* DesktopHostConfig;
  const fleet = yield* RevitFleet;
  const cache = yield* HeavyReadCache;
  const marks = yield* HostDocumentMarks;
  const clock = yield* Clock.clockWith(Effect.succeed);
  const lock = yield* Semaphore.make(1);
  // effect-edge: island, phase 5
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const launch = peRevitLaunchForConfig(config);
  const reader: Reader = {
    config,
    fleet,
    cache,
    marks,
    runs: new Map(),
    run,
    lifecycle: (operation) => run(lock.withPermits(1)(Effect.promise(operation))),
    sdk: async <T>(args: string[]) => {
      const raw = await run(runPeRevitCliWithConfig(config, args));
      const envelope = parsePeRevitEnvelope<T>(raw, args, launch);
      if (envelope.exitCode !== 0)
        throw Error(envelope.diagnostics.map((d) => `${d.code}: ${d.detail}`).join("; "));
      return envelope.result!;
    },
    now: () => clock.currentTimeMillisUnsafe(),
    sleep: (ms) => run(Effect.sleep(ms)),
  };
  const reads = new Set<Promise<unknown>>();
  let closed = false;
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      const open = [...reader.runs.values()];
      for (const r of open) r.cancelled = true;
      await Promise.allSettled(open.map((r) => r.cancelNative()));
      while (reads.size) await Promise.allSettled([...reads]);
      reader.runs.clear();
    }),
  );
  return {
    read: (options: ReadFamiliesOptions) => {
      if (closed) return Promise.reject(Error("The Families reader closed with its host."));
      const read = readFamiliesProgressively(reader, options);
      reads.add(read);
      void read.then(
        () => reads.delete(read),
        () => reads.delete(read),
      );
      return read;
    },
    cancel: (id: string, document: DocumentKey) => cancelFamiliesRead(reader, id, document),
    lifecycle: reader.lifecycle,
  };
});

export class FamiliesReader extends Context.Service<
  FamiliesReader,
  Effect.Success<typeof makeFamiliesReader>
>()("pe/FamiliesReader") {
  static readonly layer = Layer.effect(FamiliesReader, makeFamiliesReader);
}
