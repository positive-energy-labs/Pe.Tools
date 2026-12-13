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
 * - `RevitFleet.events` and `ContentStore.changes` → `FactClock`: here (`factFeedLayer`). Neither
 *   source knows the read door exists; the composition root is where they meet.
 */
import type { FeedDep } from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { Clock, Effect, Layer, Stream } from "effect";
import { hostFact } from "../../host-internal/src/sqlite/schema-facts.ts";
import { heavyReadCacheLayer } from "./cache/index.ts";
import { fleetLayer, RevitFleetLimits, type RevitFleetLimitsConfig } from "./fleet/index.ts";
import {
  checkpointHistoryLayer,
  checkpointHistoryLayerWith,
  type CheckpointHistoryLimitsConfig,
} from "./history/index.ts";
import {
  homeReadLayer,
  homesServiceLayer,
  settingFileDep,
  type HomeReadOptions,
} from "./homes/index.ts";
import { journalLayer, workRoutesLayer, type JournalOptions } from "./journal/index.ts";
import {
  AuthorityDb,
  ContentStore,
  type BlobStore,
  type CacheDb,
  type ContentAddress,
  type Credentials,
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

/** Every bottom port a shell (desktop, Cloudflare Worker/DO, or Gate 3 in-memory test) provides. */
export type CorePorts =
  | AuthorityDb
  | CacheDb
  | BlobStore
  | ContentStore
  | RevitTransport
  | PrincipalVerifier
  | Credentials
  | HostConfig
  | HostContributions;

/** Every core domain service composed by `hostCoreLayer`. */
export type CoreServices =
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
  readonly journal?: JournalOptions;
  readonly history?: Partial<CheckpointHistoryLimitsConfig>;
  readonly homeRead?: HomeReadOptions;
  readonly fleet?: Partial<RevitFleetLimitsConfig>;
  readonly readDoorMaxRetries?: number;
  readonly factClockMaxDeps?: number;
}

/** A dep the clock can hold, or none: an adapter-minted id a dep cannot spell is one no read recorded. */
const spelled = (spell: () => FeedDep): ReadonlyArray<FeedDep> => {
  try {
    return [spell()];
  } catch {
    return [];
  }
};

/**
 * What one content hint moves, matching what `HomeRead` records: the file, every directory that
 * lists it, and the home root. A whole-home hint (`relPath: ""`) moves the home root only: the
 * clock matches deps exactly, so a read of one file under that home is not fenced by it.
 */
const contentDeps = (at: ContentAddress): ReadonlyArray<FeedDep> => {
  const { homeId, relPath } = at;
  const setting = settingFileDep(at);
  const segments = relPath.split("/").filter((segment) => segment !== "");
  const paths = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  return [
    ...(setting ? [setting] : []),
    ...paths.flatMap((path) => spelled(() => feedDep.file(homeId, path))),
    ...spelled(() => feedDep.home(homeId)),
  ];
};

const slot = (document: FleetDocument) => `${document.sessionId}\0${document.act.key}`;
/** Which opening a roster row is. A new revision of the same opening arrives as `document-changed`. */
const openStamp = ({ act: { fence } }: FleetDocument) =>
  [fence.incarnationId, fence.openId, fence.keyEpoch].join("\0");

/**
 * Moves `FactClock` from Revit and content changes, so a read whose deps move mid-evaluation
 * retries (and a later caller never joins a flight that started before the change). One fiber per
 * source, subscribed before the build returns, ended by the layer's `Scope`.
 */
const factFeedLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const clock = yield* FactClock;
    const db = yield* AuthorityDb;
    const fleet = yield* RevitFleet;
    const content = yield* ContentStore;
    const commit = (deps: Iterable<FeedDep>) =>
      Effect.gen(function* () {
        const list = [...deps];
        if (!list.length) return;
        const nowMs = yield* Clock.currentTimeMillis;
        // Persist reading facts in `host_fact` so `ReadDoor.seq` and `/feed` share one monotonic
        // sequence space (P-064) and every subsequent `/feed` fact has `fact.seq > held.seq`.
        const committed = yield* db
          .tx("fact-feed.commit", (tx) =>
            list.map((dep) => ({
              dep,
              seq: tx
                .insert(hostFact)
                .values({
                  kind: "reading",
                  runRef: null,
                  payloadJson: JSON.stringify({ kind: "reading", key: dep, dep }),
                  createdMs: nowMs,
                })
                .returning({ seq: hostFact.seq })
                .get()!.seq,
            })),
          )
          .pipe(Effect.orElseSucceed(() => list.map((dep) => ({ dep, seq: undefined }))));
        for (const entry of committed) {
          yield* clock.commit(entry.dep, entry.seq);
        }
      });

    // `${sessionId}\0${documentKey}` → that row in the last roster this build saw. A session
    // ending is always followed by a roster without it, so the roster diff covers it.
    let opens = new Map<string, FleetDocument>();
    let sessions = new Set<string>();
    let lastComplete: boolean | undefined;
    let rosterInitialized = false;
    const rowSignature = (doc: FleetDocument) =>
      [openStamp(doc), doc.isActive, doc.title, doc.projectHome ?? ""].join("\0");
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
        else if (rowSignature(now) !== rowSignature(before)) metadataChanged = true;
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
  const journal = journalLayer(options.journal).pipe(
    Layer.provideMerge(Layer.mergeAll(fleet, clock, cacheAndHistory)),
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
  return Layer.fresh(factFeedLayer.pipe(Layer.provideMerge(door)));
}
