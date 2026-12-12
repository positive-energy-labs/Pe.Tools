/**
 * Single portable composition root for `@pe/host-core` (ADR 0072).
 *
 * Composes every core service (`CoreServices`) from the frozen bottom ports (`CorePorts`) with
 * zero module-level state so multiple independent host instances can run concurrently in one process.
 */
import { Layer } from "effect";
import { heavyReadCacheLayer } from "./cache/index.ts";
import { fleetLayer, RevitFleetLimits, type RevitFleetLimitsConfig } from "./fleet/index.ts";
import {
  checkpointHistoryLayer,
  checkpointHistoryLayerWith,
  type CheckpointHistoryLimitsConfig,
} from "./history/index.ts";
import { homeReadLayer, homesServiceLayer, type HomeReadOptions } from "./homes/index.ts";
import { journalLayer, type JournalOptions } from "./journal/index.ts";
import type {
  AuthorityDb,
  BlobStore,
  CacheDb,
  ContentStore,
  Credentials,
  HostConfig,
  HostContributions,
  PrincipalVerifier,
  RevitTransport,
} from "./ports.ts";
import {
  FactClock,
  ReadDoorLive,
  ReadDoorMaxRetries,
  ReadRegistry,
  type RegisteredRead,
} from "./reads/index.ts";
import type {
  ActionJournal,
  CheckpointHistory,
  HeavyReadCache,
  HomeRead,
  HomesService,
  ReadDoor,
  RevitFleet,
  RevitRead,
  RunRegistry,
  WorkRead,
  WorkWrite,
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
  | HeavyReadCache
  | CheckpointHistory
  | ReadDoor
  | HomesService
  | HomeRead;

export interface HostCoreOptions {
  readonly reads?: ReadonlyArray<RegisteredRead<any, any>>;
  readonly journal?: JournalOptions;
  readonly history?: Partial<CheckpointHistoryLimitsConfig>;
  readonly homeRead?: HomeReadOptions;
  readonly fleet?: Partial<RevitFleetLimitsConfig>;
  readonly readDoorMaxRetries?: number;
  readonly factClockMaxDeps?: number;
}

/** Composes the full portable `@pe/host-core` service graph from `CorePorts`. */
export function hostCoreLayer(
  options: HostCoreOptions = {},
): Layer.Layer<CoreServices, never, CorePorts> {
  const fleet = options.fleet
    ? fleetLayer.pipe(
        Layer.provide(
          Layer.succeed(RevitFleetLimits, {
            ...RevitFleetLimits.defaultValue(),
            ...options.fleet,
          }),
        ),
      )
    : fleetLayer;

  const journal = journalLayer(options.journal).pipe(Layer.provideMerge(fleet));
  const homes = Layer.mergeAll(homesServiceLayer, homeReadLayer(options.homeRead)).pipe(
    Layer.provideMerge(journal),
  );
  const cacheAndHistory = Layer.mergeAll(
    heavyReadCacheLayer,
    options.history ? checkpointHistoryLayerWith(options.history) : checkpointHistoryLayer,
  );
  const readDeps = Layer.mergeAll(
    homes,
    cacheAndHistory,
    FactClock.layer(options.factClockMaxDeps),
    ReadRegistry.from(options.reads ?? []),
  );
  const doorBase = ReadDoorLive.pipe(Layer.provideMerge(readDeps));
  const door =
    options.readDoorMaxRetries !== undefined
      ? doorBase.pipe(Layer.provide(Layer.succeed(ReadDoorMaxRetries, options.readDoorMaxRetries)))
      : doorBase;

  return door as Layer.Layer<CoreServices, never, CorePorts>;
}
