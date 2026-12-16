import { Clock, Context, Effect, Layer, Semaphore } from "effect";
import { z } from "zod";
import {
  canonicalRouteInput,
  documentChangeSpanSchema,
  type AppliedFilter,
  type DocumentKey,
  type DocumentActTarget,
  type DocumentMark,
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
import {
  documentMarkOf,
  sameDocumentMark,
  HeavyReadCache,
  RevitFleet,
  type FleetDocument,
  type FleetRoster,
} from "@pe/host-core";

type Matrix = RevitMatrixLoadedFamilies.Res.Response;
type Family = Matrix["families"][number];
type Source = NonNullable<Matrix["source"]>;
type Item = Source["families"][number];
type Sample = { ms: number; types: number };
export const MAX_COST_FAMILIES = 512;
const costsSchema = z.object({
  startupMs: z.number().min(1_000),
  families: z.record(z.string(), z.object({ ms: z.number(), types: z.number() })),
});

/** Merge family read timing samples with an LRU cap so the cached JSON stays bounded. */
export function mergeCostFamilies(
  prior: Readonly<Record<string, Sample>>,
  fresh: Readonly<Record<string, Sample>>,
): Record<string, Sample> {
  const merged = new Map<string, Sample>(Object.entries(prior));
  for (const [key, sample] of Object.entries(fresh)) {
    merged.delete(key);
    merged.set(key, sample);
  }
  while (merged.size > MAX_COST_FAMILIES) {
    const oldest = merged.keys().next().value;
    if (oldest === undefined) break;
    merged.delete(oldest);
  }
  return Object.fromEntries(merged);
}

function readCosts(raw: string | undefined): z.output<typeof costsSchema> {
  if (raw !== undefined) {
    try {
      const decoded = costsSchema.safeParse(JSON.parse(raw));
      if (decoded.success) {
        return {
          startupMs: decoded.data.startupMs,
          families: mergeCostFamilies(decoded.data.families, {}),
        };
      }
    } catch {
      // Invalid cached timings can be recalculated from the next read.
    }
  }
  return { startupMs: 180_000, families: {} };
}

type ProgressStore = {
  latestFamilies(work: WorkKey): Promise<FamiliesObservation | null>;
  saveFamiliesProgress(value: ObservationInput): Promise<FamiliesObservation>;
  saveFamilies(value: ObservationInput): Promise<FamiliesObservation>;
  clearFamiliesProgress(document: DocumentKey, filter: AppliedFilter): Promise<void>;
};
type ObservationInput = Omit<FamiliesObservation, "id" | "completedAt" | "result"> & {
  readonly result: unknown;
};

type Executor = {
  run(item: Item): Promise<Matrix>;
  dispose(): Promise<void>;
};

interface ScratchFolder {
  copy(source: string, workerId: string): Promise<string>;
  remove(): Promise<void>;
}

export interface FamiliesReaderPorts {
  readonly store: (cache: HeavyReadCache["Service"], now: () => string) => ProgressStore;
  readonly documentRow: (
    roster: FleetRoster,
    key: DocumentKey,
    fence?: OpenFence,
    session?: string,
  ) => FleetDocument | undefined;
  readonly readNative: (
    fleet: RevitFleet["Service"],
    target: Target,
    key: typeof OP,
    input: RevitMatrixLoadedFamilies.Req.Request,
    requestId: string,
  ) => Effect.Effect<Matrix, unknown>;
  readonly workerDocument: (
    fleet: RevitFleet["Service"],
    sdkSession: string,
    openId: string,
  ) => Effect.Effect<Target | undefined>;
  readonly sdk: <T>(args: string[]) => Effect.Effect<T, Error>;
  readonly workerLaunch: { project?: string; snapshot: boolean };
  readonly scratch: () => Promise<ScratchFolder>;
  readonly canStartWorker: () => boolean;
  readonly schedule: (options: {
    items: readonly Item[];
    primary: Executor;
    acquire: (useful: () => boolean) => Promise<Executor | null>;
    cost: (item: Item) => number;
    startupMs: () => number;
    canExpand: () => boolean;
    cancelled: () => boolean;
    completed: (item: Item, value: Matrix) => Promise<void>;
    warning: (error: unknown) => void;
  }) => Promise<void>;
  readonly costs: {
    read: Effect.Effect<string | undefined, unknown>;
    update(change: (raw: string | undefined) => string): Effect.Effect<void, unknown>;
  };
}
/** Where one native read runs: the session whose roster row holds the key. */
type Target = { session: string; key: DocumentKey; fence?: OpenFence };
type Run = {
  document: DocumentKey;
  work: WorkKey;
  cancelled: boolean;
  cancelNative: () => Promise<void>;
};
const OP = "revit.matrix.loaded-families";
type Phases = NonNullable<FamiliesObservation["phases"]>;
const PHASE_KEYS = {
  Check: "check",
  Prepare: "prepare",
  Extract: "extract",
  Matrix: "matrix",
} as const satisfies Record<
  NonNullable<RevitMatrixLoadedFamilies.Req.Request["phase"]>,
  keyof Phases
>;
const CHANGED = "The project changed during the Families read. Read again.";
type DocumentBasis = z.output<typeof documentChangeSpanSchema>["before"];

/** The exact SDK basis a mark names, or none when the roster did not supply its source. */
const markBasis = (mark: DocumentMark): DocumentBasis | undefined =>
  mark.source === undefined
    ? undefined
    : { key: mark.key, source: mark.source, fence: mark.fence, revision: mark.changeRevision };

/** A complete reading of this document, filter and opening whose mark names an exact SDK basis. */
function reusableBasis(
  prior: FamiliesObservation | null,
  document: DocumentKey,
  filter: AppliedFilter,
  fence: OpenFence | undefined,
): { prior: FamiliesObservation; since: DocumentBasis } | undefined {
  if (
    !prior?.documentMark ||
    prior.document !== document ||
    prior.progress?.state !== "complete" ||
    prior.result.page?.isTruncated ||
    !fence ||
    !sameOpenFence(prior.documentMark.fence, fence) ||
    canonicalRouteInput(prior.filter) !== canonicalRouteInput(filter)
  )
    return undefined;
  const since = markBasis(prior.documentMark);
  return since && { prior, since };
}
const detail = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Reader = {
  ports: FamiliesReaderPorts;
  fleet: RevitFleet["Service"];
  cache: HeavyReadCache["Service"];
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
  readonly fleet?: RevitFleet["Service"];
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
  const { ports, runs, run: runEffect, lifecycle, sdk, now, sleep } = reader;
  const store = ports.store(cache, () => new Date(now()).toISOString());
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
  const capturedAt = new Date(now()).toISOString();
  const records = new Map<string, Family>();
  const base: Pick<
    ObservationInput,
    "work" | "document" | "documentTitle" | "filter" | "capturedAt" | "documentMark"
  > = { work, document, documentTitle, filter, capturedAt };
  const phases: Phases = { check: 0, prepare: 0, extract: 0, matrix: 0 };
  const currentRow = async () =>
    ports.documentRow(await runEffect(fleet.roster), document, home.fence, home.session);
  // Revision moves are judged by Revit (`settle`). Around each call the host only requires the same
  // opening on the same connection, so an unrelated edit no longer aborts a long read.
  const requireOpening = async () => {
    const row = await currentRow();
    if (!row || documentMarkOf(row).connection !== base.documentMark?.connection)
      throw Error(CHANGED);
  };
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
    await requireOpening();
    if (run.cancelled) throw Error("Families read cancelled.");
    const requestId = crypto.randomUUID();
    active.set(requestId, target);
    phases[PHASE_KEYS[input.phase ?? "Matrix"]]++;
    try {
      const value = await runEffect(ports.readNative(fleet, target, OP, input, requestId));
      await requireOpening();
      return value;
    } finally {
      active.delete(requestId);
    }
  };
  /** Revit's verdict on every SDK change since `since`, stamped with the basis it reached. */
  const check = async (since: DocumentBasis) => {
    const answer = (await invoke(home, { filter, phase: "Check", since })).relevance;
    if (!answer) throw Error("The connected Revit does not answer Families relevance checks.");
    return { ...answer, span: documentChangeSpanSchema.parse(answer.span) };
  };
  const markAt = (basis: DocumentBasis): DocumentMark => ({
    key: basis.key,
    source: basis.source,
    fence: basis.fence,
    changeRevision: basis.revision,
    connection: base.documentMark!.connection,
  });
  /**
   * The read is current only if nothing since `since` touched family data; it then stamps the basis
   * Revit reached. Authored, Counts and Unknown still refuse. A mark without an SDK source cannot be
   * checked, so it keeps the exact revision comparison.
   */
  const settle = async (since: DocumentBasis | undefined) => {
    if (!since) {
      const row = await currentRow();
      if (!row || !sameDocumentMark(base.documentMark, documentMarkOf(row))) throw Error(CHANGED);
      return undefined;
    }
    const answer = await check(since);
    if (answer.verdict !== "Unaffected") throw Error(CHANGED);
    base.documentMark = markAt(answer.span.after);
    return answer.span.after;
  };
  const complete = (count: number) => ({
    runId: readId,
    state: "complete" as const,
    phase: "Complete",
    completed: count,
    total: count,
    workers: 1,
  });
  const samples: Sample[] = [];
  const newSamples: Record<string, Sample> = {};
  let workerStartupMs: number | undefined;
  let folder: Promise<ScratchFolder> | undefined;
  const costKey = (item: Item) => `${item.familyUniqueId}:${item.typeCount}`;
  try {
    const stored = await runEffect(ports.costs.read).catch(() => undefined);
    const costs = readCosts(stored);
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
    await publish("reading", "Preparing families");
    const named = selection?.session;
    const roster = await runEffect(fleet.roster);
    const row = ports.documentRow(roster, document, selection?.fence, named);
    if (!row) throw Error("This document is not open in exactly one Revit session.");
    if (selection && !sameOpenFence(row.act.fence, selection.fence))
      throw Error("The admitted Families document opening changed.");
    home = { session: row.sessionId, ...row.act };
    base.documentMark = documentMarkOf(row);
    const started = markBasis(base.documentMark);
    const reusable = reusableBasis(await store.latestFamilies(work), document, filter, home.fence);
    if (reusable) {
      const { prior, since } = reusable;
      const relevance = await check(since);
      // Unaffected copies the prior records; Counts re-collects project values over them. Either way the
      // reading is a new observation that names the prior one, stamped at the basis Revit reached.
      if (relevance.verdict === "Unaffected" || relevance.verdict === "Counts") {
        const counts = relevance.verdict === "Counts";
        if (counts) await publish("reading", "Collecting project values");
        const result: Matrix = counts
          ? await invoke(home, {
              filter,
              budget: {
                maxEntries: Math.max(1, prior.result.families.length),
                maxSamplesPerEntry: 1000,
              },
              snapshots: prior.result.families,
              includeTempPlacement: false,
            })
          : prior.result;
        // Counts ran a native Matrix after the Check: settle anything that landed meanwhile.
        const through = counts
          ? ((await settle(relevance.span.after)) ?? relevance.span.after)
          : relevance.span.after;
        base.documentMark = markAt(through);
        if (!result.page?.isTruncated) {
          const saved = await store.saveFamilies({
            ...base,
            result,
            progress: complete(result.families.length),
            reuse: {
              from: prior.id,
              through: { before: since, after: through },
              verdict: relevance.verdict,
            },
            phases,
          });
          await store.clearFamiliesProgress(document, filter);
          return saved;
        }
        // New families entered the scope past the prior budget: read in full.
        base.documentMark = documentMarkOf(row);
      }
    }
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
    const executor = (target: Target): Executor => ({
      run: (item) => invoke(target, { filter, phase: "Extract", familyId: item.familyId }),
      dispose: async () => {},
    });
    await ports.schedule({
      items: pending,
      primary: executor(home),
      cancelled: () => run.cancelled,
      cost: estimate,
      startupMs: () => costs.startupMs,
      canExpand: () =>
        !!source.copyPath &&
        ports.canStartWorker() &&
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
          newSamples[costKey(item)] = sample;
        }
        await publish("reading", "Reading families");
      },
      acquire: async (useful) => {
        const id = `families-${crypto.randomUUID().slice(0, 18)}`;
        const startedAt = now();
        let acquired = false;
        const stop = async () => {
          if (acquired) {
            await lifecycle(() =>
              sdk(
                sessionStopArgv({
                  id,
                  unsaved: "discard",
                  force: true,
                  requestId: crypto.randomUUID(),
                }),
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
            ...ports.workerLaunch,
          };
          const launched = await lifecycle(async () => {
            if (!useful()) return null;
            await sdk(sessionStartArgv({ ...start, plan: true }));
            acquired = true;
            return sdk<SessionStartResult>(
              sessionStartArgv({ ...start, requestId: crypto.randomUUID() }),
            );
          });
          if (!launched) return null;
          if (launched.phase !== "ready") throw Error("Worker Revit did not become ready.");
          workerStartupMs = costs.startupMs = Math.max(costs.startupMs, now() - startedAt);
          if (!useful()) {
            await stop();
            return null;
          }
          folder ??= ports.scratch();
          const file = await (await folder).copy(source.copyPath!, id);
          const opened = await sdk<DocOpResult>(
            docOpenArgv({
              id,
              source: file,
              detach: true,
              window: "headless",
              links: "allow",
              requestId: crypto.randomUUID(),
              deadline: "4m",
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
            target = await runEffect(ports.workerDocument(fleet, id, openId));
            if (target) break;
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
          workerStartupMs = costs.startupMs = Math.max(
            1_000,
            costs.startupMs * 0.5 + (now() - startedAt) * 0.5,
          );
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
    await settle(started);
    const saved = await store.saveFamilies({
      ...base,
      result: final,
      progress: complete(total),
      phases,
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
      ?.then((dir) => dir.remove())
      .catch((error) => {
        console.error("families-reader: asynchronous operation failed", error);
      });
    if (workerStartupMs !== undefined || Object.keys(newSamples).length) {
      // Costs only order the next read. Merge the samples collected here in one transaction
      // so reads of different documents cannot erase each other's samples.
      await runEffect(
        ports.costs.update((raw) => {
          const prior = readCosts(raw);
          return JSON.stringify({
            startupMs: workerStartupMs ?? prior.startupMs,
            families: mergeCostFamilies(prior.families, newSamples),
          });
        }),
      ).catch(() => undefined);
    }
  }
}

const makeFamiliesReader = Effect.fn("FamiliesReader.make")(function* (ports: FamiliesReaderPorts) {
  const fleet = yield* RevitFleet;
  const cache = yield* HeavyReadCache;
  const clock = yield* Clock.clockWith(Effect.succeed);
  const lock = yield* Semaphore.make(1);
  // effect-edge: island, phase 5
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const reader: Reader = {
    ports,
    fleet,
    cache,
    runs: new Map(),
    run,
    lifecycle: (operation) => run(lock.withPermits(1)(Effect.promise(operation))),
    sdk: <T>(args: string[]) => run(ports.sdk<T>(args)),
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
  };
});

export class FamiliesReader extends Context.Service<
  FamiliesReader,
  {
    read(options: ReadFamiliesOptions): Promise<FamiliesObservation>;
    cancel(id: string, document: DocumentKey): Promise<void>;
  }
>()("pe/FamiliesReader") {
  static layer<R>(ports: Effect.Effect<FamiliesReaderPorts, never, R>) {
    return Layer.effect(FamiliesReader, Effect.flatMap(ports, makeFamiliesReader));
  }
}
