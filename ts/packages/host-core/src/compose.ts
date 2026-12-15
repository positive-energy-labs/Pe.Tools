/**
 * Single portable composition root for `@pe/host-core` (ADR 0072).
 *
 * Composes every core service (`CoreServices`) from the frozen bottom ports (`CorePorts`) with
 * zero module-level state, so independent host instances run side by side in one process: every
 * map, clock, PubSub and fiber below is allocated when the layer builds and ends with its `Scope`.
 *
 * Background work each build starts, and who owns it:
 * - `PrincipalVerifier.runs` → `RunRegistry.apply` (Stop cancels the run's actions): the journal
 *   slice, inside `journalLayer`, together with boot `ActionJournal.reconcile()`. Not repeated here.
 * - `RevitFleet intake` and `ContentStore.changes` → `FactClock`: here (`factFeedLayer`). Neither
 *   source knows the read door exists; the composition root is where they meet.
 */
import type { DocumentKey, FeedDep } from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { max } from "drizzle-orm";
import { hostFact } from "../../host-internal/src/sqlite/schema-facts.ts";
import { Clock, Context, Effect, Layer, Stream, Semaphore } from "effect";
import { heavyReadCacheLayer } from "./cache/index.ts";
import { ReadReuse, readReuseLayer } from "./reads/reuse.ts";
import { FleetIntake } from "./fleet/revit-fleet.ts";
import { fleetLayer, RevitFleetLimits, type RevitFleetLimitsConfig } from "./fleet/index.ts";
import {
  checkpointHistoryLayer,
  checkpointHistoryLayerWith,
  type CheckpointHistoryLimitsConfig,
} from "./history/index.ts";
import {
  homeReadLayer,
  homesServiceLayer,
  contentDeps,
  insertReadingFacts,
  spelled,
  type HomeReadOptions,
} from "./homes/index.ts";
import { journalLayer, workRoutesLayer } from "./journal/index.ts";
import {
  AuthorityDb,
  ContentStore,
  type BlobStore,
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
  type FleetRoster,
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

export { FleetIntake };
export { resolveRoster, dispatchRead } from "./fleet/revit-read.ts";

/** Every bottom port a shell (desktop, Cloudflare Worker/DO, or Gate 3 in-memory test) provides. */
export type CorePorts =
  | AuthorityDb
  | CacheDb
  | BlobStore
  | ContentStore
  | RevitTransport
  | PrincipalVerifier
  | HostConfig
  | HostContributions;

/** Captured before journal reconciliation or fleet subscriptions can commit startup facts. */
export class HostFactStart extends Context.Service<HostFactStart, number>()("pe/HostFactStart") {}

/** Every core domain service composed by `hostCoreLayer`. */
export type CoreServices =
  | ReadReuse
  | FleetIntake
  | HostFactStart
  | RevitFleet
  | RevitRead
  | ActionJournal
  | RunRegistry
  | WorkRead
  | WorkWrite
  | WorkRoutes
  | HeavyReadCache
  | CheckpointHistory
  | ReadDoor
  | FactClock
  | HomesService
  | HomeRead;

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

const slot = (document: FleetDocument) => `${document.sessionId}\0${document.act.fence.openId}`;
const openStamp = ({ act, changeRevision }: FleetDocument) =>
  JSON.stringify([act.key, act.fence, changeRevision]);

/**
 * Moves `FactClock` from Revit and content changes, so a read whose deps move mid-evaluation
 * retries (and a later caller never joins a flight that started before the change). Fleet intake advances both clocks before fan-out.
 */
const factFeedLayer = Layer.effect(
  FleetIntake,
  Effect.gen(function* () {
    const clock = yield* FactClock;
    const db = yield* AuthorityDb;
    const time = yield* Clock.Clock;
    const content = yield* ContentStore;
    const commit = (deps: Iterable<FeedDep>) => {
      const list = [...deps];
      if (!list.length) return Effect.void;
      const nowMs = time.currentTimeMillisUnsafe();
      // The local drift fence moves before any I/O. External cursors use persisted host_fact.seq.
      for (const dep of list) clock.commitSync(dep);
      return db
        .tx("fact-feed.commit", (tx) => insertReadingFacts(tx, list, nowMs))
        .pipe(Effect.ignore);
    };

    // Tokens survive metadata-only updates and nothing else. Object identity cannot cross boots.
    const tokens = new WeakMap<FleetDocument, Semaphore.Semaphore>();
    const marks = new Map<DocumentKey, number>();
    let observedSince = time.currentTimeMillisUnsafe();
    let opens = new Map<string, FleetDocument>();
    let sessions = new Set<string>();
    let lastComplete: boolean | undefined;
    let rosterInitialized = false;
    const rowSignature = (doc: FleetDocument) =>
      [openStamp(doc), doc.isActive, doc.title, doc.projectHome ?? ""].join("\0");
    const accept = (
      roster: FleetRoster,
      explicit: readonly FleetDocument[] = [],
      broken?: string | true,
    ) => {
      const nextSessions = new Set(roster.sessions.map((s) => s.sessionId));
      const next = new Map(roster.documents.map((row) => [slot(row), row]));
      if (!rosterInitialized && nextSessions.size === 0 && next.size === 0) {
        rosterInitialized = true;
        lastComplete = roster.complete;
        return Effect.void;
      }
      const moved = new Set<DocumentKey>();
      let metadataChanged = false;
      for (const [key, before] of opens) if (!next.has(key)) moved.add(before.act.key);
      for (const [key, now] of next) {
        const before = opens.get(key);
        if (
          !before ||
          openStamp(now) !== openStamp(before) ||
          explicit.includes(now) ||
          broken === true ||
          broken === now.sessionId
        ) {
          if (before) moved.add(before.act.key);
          moved.add(now.act.key);
          tokens.set(now, Semaphore.makeUnsafe(1));
        } else {
          tokens.set(now, tokens.get(before)!);
          if (rowSignature(now) !== rowSignature(before)) metadataChanged = true;
        }
      }
      const sessionsChanged =
        !rosterInitialized ||
        lastComplete !== roster.complete ||
        nextSessions.size !== sessions.size ||
        [...nextSessions].some((id) => !sessions.has(id));
      rosterInitialized = true;
      lastComplete = roster.complete;
      opens = next;
      sessions = nextSessions;
      if (moved.size === 0 && !sessionsChanged && !metadataChanged) return Effect.void;
      const deps = new Set<FeedDep>([feedDep.inventory]);
      const now = time.currentTimeMillisUnsafe();
      for (const key of moved) {
        if (marks.size >= 4096) {
          marks.clear();
          observedSince = now;
        }
        marks.set(key, now);
        spelled(() => feedDep.document(key)).forEach((dep) => deps.add(dep));
      }
      return commit(deps);
    };

    yield* Effect.forkScoped(
      Stream.runForEach(content.changes, (address) => commit(contentDeps(address))),
      { startImmediately: true },
    );
    return FleetIntake.of({
      get complete() {
        return lastComplete === true;
      },
      get observedSince() {
        return observedSince;
      },
      changedAt: (key) => marks.get(key) ?? null,
      basis: (doc) => {
        const current = opens.get(slot(doc));
        return current && tokens.get(current) === tokens.get(doc) ? tokens.get(doc) : undefined;
      },
      accept,
    });
  }),
);

/**
 * Composes the full portable `@pe/host-core` service graph from `CorePorts`. Every call builds one
 * independent host: two calls never share a service instance, whatever memo map builds them.
 */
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

  // Build ONE FactClock (with `externalSeq` backed by AuthorityDb `max(host_fact.seq)` for P-064)
  // and Cache/History BEFORE journal/homes so WorkWrite, ActionJournal (including automatic
  // after-write History checkpoints), HomesService, RevitFleet, ContentStore, and ReadDoor all
  // share the single monotonic clock and history store (P-025, P-049, P-064).
  const clock = FactClock.layerWithDb(options.factClockMaxDeps);
  // One Work route registry: the journal checks puts against it and history reads stamps with it.
  const cacheAndHistory = Layer.mergeAll(
    heavyReadCacheLayer,
    options.history ? checkpointHistoryLayerWith(options.history) : checkpointHistoryLayer,
  ).pipe(Layer.provideMerge(workRoutesLayer));
  const intake = factFeedLayer.pipe(Layer.provideMerge(clock));
  const observedFleet = fleet.pipe(Layer.provideMerge(intake));
  const journal = journalLayer().pipe(
    Layer.provideMerge(
      Layer.mergeAll(readReuseLayer.pipe(Layer.provideMerge(observedFleet)), cacheAndHistory),
    ),
  );
  const homes = Layer.mergeAll(homesServiceLayer, homeReadLayer(options.homeRead)).pipe(
    Layer.provideMerge(journal),
  );
  const readDeps = Layer.mergeAll(homes, ReadRegistry.from(options.reads ?? []));
  const readDoor = options.productFile
    ? ReadDoorLive.pipe(Layer.provide(Layer.succeed(ProductFileRead, options.productFile)))
    : ReadDoorLive;
  const doorBase = readDoor.pipe(Layer.provideMerge(readDeps));
  const door =
    options.readDoorMaxRetries !== undefined
      ? doorBase.pipe(Layer.provide(Layer.succeed(ReadDoorMaxRetries, options.readDoorMaxRetries)))
      : doorBase;

  // No cast: the compiler proves every requirement is a `CorePort`. `fresh`: the slice layers are
  // module constants and Effect memoizes layers by reference (a forked memo map reads its parent's
  // entries), so without it a second host built through the same memo map would reuse the first
  // host's fleet, journal and clock. Each call is one host; sharing inside it is unchanged.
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
  return Layer.fresh(door.pipe(Layer.provideMerge(start)));
}
