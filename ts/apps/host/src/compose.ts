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
  desktopPrincipalVerifierLayer,
  type DesktopPrincipalVerifierOptions,
} from "./local/principal-verifier.ts";
import {
  desktopRevitOperatorLayer,
  desktopRevitTransportLayer,
  RevitOperatorClient,
  type DesktopRevitTransportOptions,
} from "./local/revit-transport.ts";
import { EvidenceStore } from "./evidence/routes.ts";
import { nativeOutputLayer } from "./native-output.ts";
import { verifyDesktopDocumentFence } from "./instances-actions.ts";
import { makeDesktopReadDefinitions, type DesktopReadRuntime } from "./reads/desktop-reads.ts";

type DesktopOnlyServices =
  | DesktopBlobStore
  | EvidenceStore
  | DesktopHostConfig
  | RevitOperatorClient
  | RhvacRunner
  | SpaceRunner
  | SpaceStagingInbox;

export type DesktopPorts = CorePorts | DesktopOnlyServices;

export type DesktopHostServices = CoreServices | DesktopPorts;

export interface LocalPortsOptions {
  readonly authorityDb?: DesktopAuthorityDbOptions & { readonly path?: string };
  readonly cacheDb?: { readonly path?: string };
  readonly blobs?: { readonly rootDir?: string };
  readonly contentStore?: DesktopContentStoreOptions;
  readonly revitOperatorLayer?: Layer.Layer<RevitOperatorClient>;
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
}

export interface DesktopHostOptions {
  readonly ports?: LocalPortsOptions;
  readonly core?: HostCoreOptions;
  readonly readRuntime?: DesktopReadRuntime;
}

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
      installedRoot: config.installedRoot,
      rootPath: config.rootPath,
    });
  const operatorLayer = options.revitOperatorLayer ?? desktopRevitOperatorLayer(config);
  const transportLayer =
    options.revitTransportLayer ??
    desktopRevitTransportLayer({
      config,
      ...options.revitTransport,
    }).pipe(Layer.provide(operatorLayer));
  const blobsLayer = desktopBlobStoreLayer(blobsRoot);
  return Layer.mergeAll(
    DesktopHostConfig.layer(config),
    EvidenceStore.layer(authorityPath).pipe(Layer.provide(blobsLayer)),
    Layer.succeed(HostConfig, toCoreHostConfig(config)),
    desktopAuthorityDbLayer(authorityPath, { walCheckpointInterval }),
    desktopCacheDbLayer(cachePath),
    blobsLayer,
    desktopContentStoreLayer({
      config,
      stateRoot: config.stateTree,
      ...options.contentStore,
    }),
    operatorLayer,
    transportLayer,
    desktopPrincipalVerifierLayer(options.principalVerifier),
    desktopContributionsLayer({
      revitStepOptions: { verifyDocumentFence: verifyDesktopDocumentFence },
      ...options.contributions,
    }).pipe(Layer.provideMerge(rhvac), Layer.provide(operatorLayer)),
    options.spaceRunner ?? desktopSpaceRunnerLayer({ config }),
    options.spaceStaging ??
      desktopSpaceStagingLayer(join(config.rootPath, "cache", "space-staging")),
  );
}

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
              next: { kind: "again" },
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
    Effect.map(EvidenceStore, (pictures) =>
      hostCoreLayer({ ...coreOptions, nativeOutput: nativeOutputLayer(pictures) }),
    ),
  ).pipe(Layer.provideMerge(ports));
}
