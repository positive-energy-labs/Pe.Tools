import type { DocumentKey, FeedDep } from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { max } from "drizzle-orm";
import { hostFact } from "../../host-internal/src/sqlite/schema-facts.ts";
import { Clock, Context, Effect, Layer, Stream } from "effect";
import { buildReceiptsLayer, type BuildReceipts } from "./build/index.ts";
import { heavyReadCacheLayer } from "./cache/index.ts";
import { fleetLayer, RevitFleetLimits, type RevitFleetLimitsConfig } from "./fleet/index.ts";
import {
  checkpointHistoryLayer,
  checkpointHistoryLayerWith,
  designAlternativesLayer,
  HistoryOpening,
  type CheckpointHistoryLimitsConfig,
  type DesignAlternatives,
} from "./history/index.ts";
import {
  homeReadLayer,
  homesServiceLayer,
  contentDeps,
  spelled,
  type HomeReadOptions,
} from "./homes/index.ts";
import { journalLayer, workRoutesLayer } from "./journal/index.ts";
import { Readings } from "./readings/index.ts";
import { makeMovedFacts } from "./reads/reading-facts.ts";
import {
  liveModelState,
  liveSourcesLayer,
  spaceObservationsLayer,
  type SpaceObservations,
} from "./space/index.ts";
import { designSelectionResolverLayer, type DesignSelectionResolver } from "./selection/index.ts";
import { rehearsalOutcomesLayer, type RehearsalOutcomes } from "./rehearsal/index.ts";
import {
  AuthorityDb,
  ContentStore,
  type BlobStore,
  type CacheBlobStore,
  type CacheDb,
  type HostConfig,
  type HostContributions,
  type PrincipalVerifier,
  type RevitTransport,
} from "./ports.ts";
import {
  FactClock,
  ReadDoorLive,
  ReadDoorMaxRetries,
  ReadRegistry,
  type RegisteredRead,
} from "./reads/index.ts";
import {
  ProductFileRead,
  RevitFleet,
  type ActionJournal,
  type CheckpointHistory,
  type FleetDocument,
  type FleetEvent,
  type HeavyReadCache,
  type HomeRead,
  type HomesService,
  type ReadDoor,
  type RevitRead,
  type RunRegistry,
  type WorkRead,
  type WorkRoutes,
  type WorkWrite,
} from "./services.ts";

export { resolveRoster, dispatchRead, executionTargetScope } from "./fleet/revit-read.ts";

export type CorePorts =
  | AuthorityDb
  | CacheDb
  | CacheBlobStore
  | BlobStore
  | ContentStore
  | RevitTransport
  | PrincipalVerifier
  | HostConfig
  | HostContributions;

export class HostFactStart extends Context.Service<HostFactStart, number>()("pe/HostFactStart") {}

export type CoreServices =
  | HostFactStart
  | RevitFleet
  | RevitRead
  | ActionJournal
  | BuildReceipts
  | RunRegistry
  | WorkRead
  | WorkWrite
  | WorkRoutes
  | HeavyReadCache
  | CheckpointHistory
  | SpaceObservations
  | DesignSelectionResolver
  | DesignAlternatives
  | RehearsalOutcomes
  | ReadDoor
  | FactClock
  | HomesService
  | HomeRead
  | Readings;

export interface HostCoreOptions {
  readonly nativeOutput?: Layer.Layer<RevitRead, never, RevitRead>;
  readonly productFile?: typeof ProductFileRead.Service;
  readonly reads?: ReadonlyArray<RegisteredRead<any, any>>;
  readonly history?: Partial<CheckpointHistoryLimitsConfig>;
  readonly homeRead?: HomeReadOptions;
  readonly fleet?: Partial<RevitFleetLimitsConfig>;
  readonly readDoorMaxRetries?: number;
  readonly factClockMaxDeps?: number;
}

const slot = (document: FleetDocument) => `${document.sessionId}\0${document.act.key}`;
const openStamp = ({ act: { fence } }: FleetDocument) =>
  [fence.incarnationId, fence.openId, fence.keyEpoch].join("\0");

const factFeedLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const fleet = yield* RevitFleet;
    const content = yield* ContentStore;
    const db = yield* AuthorityDb;
    const clock = yield* FactClock;
    const moved = yield* makeMovedFacts;
    const commit = (deps: ReadonlyArray<FeedDep>) =>
      deps.length === 0
        ? Effect.void
        : Clock.currentTimeMillis.pipe(
            Effect.flatMap((nowMs) => db.tx("reading-facts.moved", (tx) => moved(tx, deps, nowMs))),
            Effect.catch(() => Effect.sync(() => deps.forEach((dep) => clock.commitSync(dep)))),
          );

    let opens = new Map<string, FleetDocument>();
    let sessions = new Set<string>();
    let lastComplete: boolean | undefined;
    let rosterInitialized = false;
    const projectSignature = ({ projectHome, projectBinding }: FleetDocument) =>
      JSON.stringify([projectHome ?? null, projectBinding ?? null]);
    const fleetDeps = (event: FleetEvent): ReadonlyArray<FeedDep> => {
      if (event.type === "document-changed") {
        const moved = new Set<FeedDep>([feedDep.inventory]);
        spelled(() => feedDep.document(event.document.act.key)).forEach((dep) => moved.add(dep));
        return [...moved];
      }
      if (event.type === "session-ended") {
        if (!sessions.has(event.sessionId)) return [];
        sessions.delete(event.sessionId);
        return [feedDep.inventory];
      }
      const nextSessions = new Set(event.roster.sessions.map((s) => s.sessionId));
      const next = new Map(event.roster.documents.map((row) => [slot(row), row]));
      if (!rosterInitialized && nextSessions.size === 0 && next.size === 0) {
        rosterInitialized = true;
        lastComplete = event.roster.complete;
        return [];
      }
      const moved = new Set<FeedDep>();
      const touch = (document: FleetDocument) =>
        spelled(() => feedDep.document(document.act.key)).forEach((dep) => moved.add(dep));
      let metadataChanged = false;
      for (const [key, before] of opens) {
        const now = next.get(key);
        if (!now || openStamp(now) !== openStamp(before)) touch(before);
        else if (projectSignature(now) !== projectSignature(before)) touch(now);
        else if (now.title !== before.title || now.isActive !== before.isActive)
          metadataChanged = true;
      }
      for (const [key, now] of next) {
        const before = opens.get(key);
        if (!before || openStamp(now) !== openStamp(before)) touch(now);
      }
      const sessionsChanged =
        !rosterInitialized ||
        lastComplete !== event.roster.complete ||
        nextSessions.size !== sessions.size ||
        [...nextSessions].some((id) => !sessions.has(id));
      rosterInitialized = true;
      lastComplete = event.roster.complete;
      opens = next;
      sessions = nextSessions;
      if (moved.size === 0 && !sessionsChanged && !metadataChanged) return [];
      moved.add(feedDep.inventory);
      return [...moved];
    };

    yield* Effect.forkScoped(
      Stream.runForEach(fleet.events, (event) => commit(fleetDeps(event))),
      { startImmediately: true },
    );
    yield* Effect.forkScoped(
      Stream.runForEach(content.changes, (address) => commit(contentDeps(address))),
      { startImmediately: true },
    );
  }),
);

export function hostCoreLayer(
  options: HostCoreOptions = {},
): Layer.Layer<CoreServices, never, CorePorts> {
  const rawFleet = options.fleet
    ? fleetLayer.pipe(
        Layer.provide(
          Layer.succeed(RevitFleetLimits, {
            ...RevitFleetLimits.defaultValue(),
            ...options.fleet,
          }),
        ),
      )
    : fleetLayer;
  const fleet = options.nativeOutput
    ? options.nativeOutput.pipe(Layer.provideMerge(rawFleet))
    : rawFleet;

  const clock = FactClock.layerWithDb(options.factClockMaxDeps);
  const liveSources = liveSourcesLayer.pipe(Layer.provide(fleet));
  const historyOpening = Layer.effect(
    HistoryOpening,
    Effect.gen(function* () {
      const revit = yield* RevitFleet;
      return (document: DocumentKey) =>
        Effect.map(revit.roster, (roster) => liveModelState(roster, document));
    }),
  ).pipe(Layer.provide(fleet));
  const historyAndSpace = (
    options.history ? checkpointHistoryLayerWith(options.history) : checkpointHistoryLayer
  ).pipe(
    Layer.provide(historyOpening),
    Layer.provideMerge(liveSources),
    Layer.provideMerge(rehearsalOutcomesLayer.pipe(Layer.provideMerge(spaceObservationsLayer))),
  );
  const cacheAndHistory = Layer.mergeAll(
    heavyReadCacheLayer,
    buildReceiptsLayer,
    designSelectionResolverLayer.pipe(Layer.provideMerge(historyAndSpace)),
  ).pipe(Layer.provideMerge(workRoutesLayer), Layer.provideMerge(clock));
  const journal = journalLayer().pipe(
    Layer.provideMerge(Layer.mergeAll(fleet, clock, cacheAndHistory)),
  );
  const homes = Layer.mergeAll(
    homesServiceLayer,
    homeReadLayer(options.homeRead),
    designAlternativesLayer,
  ).pipe(Layer.provideMerge(journal));
  const readDeps = Layer.mergeAll(homes, ReadRegistry.from(options.reads ?? []), Readings.layer);
  const readDoor = options.productFile
    ? ReadDoorLive.pipe(Layer.provide(Layer.succeed(ProductFileRead, options.productFile)))
    : ReadDoorLive;
  const doorBase = readDoor.pipe(Layer.provideMerge(readDeps));
  const door =
    options.readDoorMaxRetries !== undefined
      ? doorBase.pipe(Layer.provide(Layer.succeed(ReadDoorMaxRetries, options.readDoorMaxRetries)))
      : doorBase;

  const start = Layer.effect(
    HostFactStart,
    Effect.gen(function* () {
      return yield* (yield* AuthorityDb)
        .read(
          (db) =>
            db
              .select({ head: max(hostFact.seq) })
              .from(hostFact)
              .get()?.head ?? 0,
        )
        .pipe(Effect.orDie);
    }),
  );
  return Layer.fresh(factFeedLayer.pipe(Layer.provideMerge(door), Layer.provideMerge(start)));
}
