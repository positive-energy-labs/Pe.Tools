/**
 * Single desktop composition root (ADR 0072).
 *
 * Wires all `@pe/host-core` bottom ports (`CorePorts`) plus desktop-only services
 * (`DesktopHostConfig`, `RhvacRunner`) from an explicit
 * `DesktopHostConfigValue` — ZERO import-time side effects and ZERO module globals.
 */
import {
  HostConfig,
  Refused,
  hostCoreLayer,
  RevitTransport,
  RhvacRunner,
  SpaceRunner,
  SpaceStagingInbox,
  type CorePorts,
  type CoreServices,
  type HostCoreOptions,
  type RouteContribution,
  type StepContribution,
} from "@pe/host-core";
import { Effect, Layer } from "effect";
import { join } from "node:path";
import {
  desktopBlobsRoot,
  desktopCacheDbPath,
  DesktopHostConfig,
  desktopPeDbPath,
  toCoreHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { desktopAuthorityDbLayer, type DesktopAuthorityDbOptions } from "./local/authority-db.ts";
import { DesktopBlobStore, desktopBlobStoreLayer } from "./local/blob-store.ts";
import { desktopCacheDbLayer } from "./local/cache-db.ts";
import {
  desktopContentStoreLayer,
  type DesktopContentStoreOptions,
} from "./local/content-store.ts";
import {
  desktopContributionsLayer,
  desktopRhvacRunnerLayer,
  desktopSpaceRunnerLayer,
} from "./local/contributions.ts";
import { desktopSpaceStagingLayer } from "./local/space-staging.ts";
import {
  RehearsalWorker,
  rehearsalWorkerCliLayer,
  rehearsalWorkerLayer,
  type RehearsalWorkerCli,
} from "./local/rehearsal-worker.ts";
import {
  desktopPrincipalVerifierLayer,
  type DesktopPrincipalVerifierOptions,
} from "./local/principal-verifier.ts";
import {
  desktopRevitTransportLayer,
  type DesktopRevitTransportOptions,
} from "./local/revit-transport.ts";
import { PictureCaptureStore } from "./captures-route.ts";
import { nativeOutputLayer } from "./native-output.ts";
import { verifyDesktopDocumentFence } from "./instances-actions.ts";
import { makeDesktopReadDefinitions, type DesktopReadRuntime } from "./reads/desktop-reads.ts";

/** Desktop-only services provided beside the portable `CorePorts`. */
type DesktopOnlyServices =
  | DesktopBlobStore
  | PictureCaptureStore
  | DesktopHostConfig
  | RhvacRunner
  | SpaceRunner
  | SpaceStagingInbox
  | RehearsalWorker;

/** Every bottom-layer service provided by `localPortsLayer`. */
export type DesktopPorts = CorePorts | DesktopOnlyServices;

/** Full service graph provided by `desktopHostLayer` (portable `CoreServices` + `DesktopPorts`). */
export type DesktopHostServices = CoreServices | DesktopPorts;

export interface LocalPortsOptions {
  readonly authorityDb?: DesktopAuthorityDbOptions & { readonly path?: string };
  readonly cacheDb?: { readonly path?: string };
  readonly blobs?: { readonly rootDir?: string };
  readonly contentStore?: DesktopContentStoreOptions;
  readonly revitTransport?: DesktopRevitTransportOptions;
  readonly revitTransportLayer?: Layer.Layer<RevitTransport>;
  readonly principalVerifier?: DesktopPrincipalVerifierOptions;
  readonly contributions?: {
    readonly routes?: ReadonlyArray<RouteContribution>;
    readonly steps?: ReadonlyArray<StepContribution>;
  };
  readonly rhvacRunner?: Layer.Layer<RhvacRunner>;
  readonly spaceRunner?: Layer.Layer<SpaceRunner>;
  readonly spaceStaging?: Layer.Layer<SpaceStagingInbox>;
  /** The `pe-revit` CLI the detached rehearsal worker drives. */
  readonly rehearsalWorkerCli?: Layer.Layer<RehearsalWorkerCli>;
}

export interface DesktopHostOptions {
  readonly ports?: LocalPortsOptions;
  readonly core?: HostCoreOptions;
  /** Per-host late-bound read runtime bridged into `@pe/host-core`'s `ReadRegistry`. */
  readonly readRuntime?: DesktopReadRuntime;
}

/**
 * Build the complete desktop bottom-port layer from explicit `DesktopHostConfigValue`.
 * Provides all `CorePorts` plus `DesktopHostConfig` and `RhvacRunner`.
 */
export function localPortsLayer(
  config: DesktopHostConfigValue,
  options: LocalPortsOptions = {},
): Layer.Layer<DesktopPorts> {
  const authorityPath = options.authorityDb?.path ?? desktopPeDbPath(config);
  const walCheckpointInterval =
    options.authorityDb?.walCheckpointInterval !== undefined
      ? options.authorityDb.walCheckpointInterval
      : "30 seconds";
  const cachePath = options.cacheDb?.path ?? desktopCacheDbPath(config);
  const blobsRoot = options.blobs?.rootDir ?? desktopBlobsRoot(config);

  const rhvac =
    options.rhvacRunner ??
    desktopRhvacRunnerLayer({
      sourceRoot: config.sourceRoot,
      rootPath: config.rootPath,
    });
  return Layer.mergeAll(
    DesktopHostConfig.layer(config),
    PictureCaptureStore.layer(config.stateTree().directory("captures")),
    Layer.succeed(HostConfig, toCoreHostConfig(config)),
    desktopAuthorityDbLayer(authorityPath, { walCheckpointInterval }),
    desktopCacheDbLayer(cachePath),
    desktopBlobStoreLayer(blobsRoot),
    desktopContentStoreLayer({
      config,
      stateRoot: config.stateTree,
      ...options.contentStore,
    }),
    options.revitTransportLayer ??
      desktopRevitTransportLayer({
        config,
        ...options.revitTransport,
      }),
    desktopPrincipalVerifierLayer(options.principalVerifier),
    desktopContributionsLayer({
      revitCliConfig: config,
      revitCliStepOptions: { verifyDocumentFence: verifyDesktopDocumentFence },
      ...options.contributions,
    }).pipe(Layer.provideMerge(rhvac)),
    options.spaceRunner ?? desktopSpaceRunnerLayer({ config }),
    // Revit writes here through `ProductRuntimeLayout.Cache` ("space-staging"); see space-staging.ts.
    options.spaceStaging ??
      desktopSpaceStagingLayer(join(config.rootPath, "cache", "space-staging")),
    rehearsalWorkerLayer.pipe(
      Layer.provide(options.rehearsalWorkerCli ?? rehearsalWorkerCliLayer(config)),
    ),
  );
}

/**
 * Compose `@pe/host-core`'s `hostCoreLayer` over `localPortsLayer(config)`.
 * The scoped desktop graph built by the T3 plugin.
 */
export function desktopHostLayer(
  config: DesktopHostConfigValue,
  options: DesktopHostOptions = {},
): Layer.Layer<DesktopHostServices> {
  const readRuntime = options.readRuntime ?? {};
  const ports = localPortsLayer(config, options.ports);
  const coreOptions: HostCoreOptions = {
    productFile: (key, args, opening) =>
      readRuntime.productFile
        ? readRuntime.productFile(key, args, opening)
        : Effect.fail(
            new Refused({
              problem: "read.file-unavailable",
              status: 503,
              message: `Host file ${key} is unavailable`,
            }),
          ),
    ...options.core,
    ...(options.core?.reads !== undefined
      ? {}
      : { reads: makeDesktopReadDefinitions(readRuntime) }),
  };
  return Layer.unwrap(
    Effect.map(PictureCaptureStore, (pictures) =>
      hostCoreLayer({ ...coreOptions, nativeOutput: nativeOutputLayer(pictures) }),
    ),
  ).pipe(Layer.provideMerge(ports));
}
