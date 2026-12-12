/**
 * Single desktop composition root (ADR 0072).
 *
 * Wires all 9 `@pe/host-core` bottom ports (`CorePorts`) plus desktop-only services
 * (`DesktopHostConfig`, `PagePreviewCapturer`, `RhvacRunner`) from an explicit
 * `DesktopHostConfigValue` — ZERO import-time side effects and ZERO module globals.
 *
 * Both standalone `host-program.ts` and the single-server T3 plugin (`plugin.ts`) boot
 * through `desktopHostLayer`, sharing one scoped service graph per host instance.
 */
import {
  HostConfig,
  hostCoreLayer,
  PagePreviewCapturer,
  RhvacRunner,
  type CorePorts,
  type CoreServices,
  type HostCoreOptions,
  type RouteContribution,
  type StepContribution,
  type ToolContribution,
} from "@pe/host-core";
import { Layer } from "effect";
import {
  desktopBlobsRoot,
  desktopCacheDbPath,
  DesktopHostConfig,
  desktopPeDbPath,
  toCoreHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { desktopAuthorityDbLayer, type DesktopAuthorityDbOptions } from "./local/authority-db.ts";
import { desktopBlobStoreLayer } from "./local/blob-store.ts";
import { desktopCacheDbLayer } from "./local/cache-db.ts";
import {
  desktopContentStoreLayer,
  type DesktopContentStoreOptions,
} from "./local/content-store.ts";
import {
  desktopContributionsLayer,
  desktopPagePreviewCapturerLayer,
  desktopRhvacRunnerLayer,
  type LocalMcpToolsOptions,
} from "./local/contributions.ts";
import { desktopCredentialsLayer, type DesktopCredentialsOptions } from "./local/credentials.ts";
import {
  desktopPrincipalVerifierLayer,
  type DesktopPrincipalVerifierOptions,
} from "./local/principal-verifier.ts";
import {
  desktopRevitTransportLayer,
  type DesktopRevitTransportOptions,
} from "./local/revit-transport.ts";
import { makeDesktopReadDefinitions, type DesktopReadRuntime } from "./reads/desktop-reads.ts";

/** Desktop-only services provided beside the 9 portable `CorePorts`. */
type DesktopOnlyServices = DesktopHostConfig | PagePreviewCapturer | RhvacRunner;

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
  readonly principalVerifier?: DesktopPrincipalVerifierOptions;
  readonly credentials?: DesktopCredentialsOptions;
  readonly contributions?: {
    readonly routes?: ReadonlyArray<RouteContribution>;
    readonly tools?: ReadonlyArray<ToolContribution>;
    readonly steps?: ReadonlyArray<StepContribution>;
    readonly localMcp?: LocalMcpToolsOptions;
  };
  readonly pagePreviewCapturer?: Layer.Layer<PagePreviewCapturer>;
  readonly rhvacRunner?: Layer.Layer<RhvacRunner>;
}

export interface DesktopHostOptions {
  readonly ports?: LocalPortsOptions;
  readonly core?: HostCoreOptions;
  /** Per-host late-bound read runtime bridged into `@pe/host-core`'s `ReadRegistry`. */
  readonly readRuntime?: DesktopReadRuntime;
}

/**
 * Build the complete desktop bottom-port layer from explicit `DesktopHostConfigValue`.
 * Provides all 9 `CorePorts` plus `DesktopHostConfig`, `PagePreviewCapturer`, and `RhvacRunner`.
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

  return Layer.mergeAll(
    DesktopHostConfig.layer(config),
    Layer.succeed(HostConfig, toCoreHostConfig(config)),
    desktopAuthorityDbLayer(authorityPath, { walCheckpointInterval }),
    desktopCacheDbLayer(cachePath),
    desktopBlobStoreLayer(blobsRoot),
    desktopContentStoreLayer({
      config,
      stateRoot: config.stateTree,
      ...options.contentStore,
    }),
    desktopRevitTransportLayer({
      config,
      ...options.revitTransport,
    }),
    desktopPrincipalVerifierLayer(options.principalVerifier),
    desktopCredentialsLayer({
      config,
      stateRoot: config.stateTree,
      lane: config.lane,
      ...options.credentials,
    }),
    desktopContributionsLayer({
      revitCliConfig: config,
      ...options.contributions,
    }),
    options.pagePreviewCapturer ?? desktopPagePreviewCapturerLayer,
    options.rhvacRunner ??
      desktopRhvacRunnerLayer({ sourceRoot: config.sourceRoot, rootPath: config.rootPath }),
  );
}

/**
 * Compose `@pe/host-core`'s `hostCoreLayer` over `localPortsLayer(config)`.
 * One scoped boot graph for both `host-program.ts` (standalone) and `plugin.ts` (T3 plugin).
 */
export function desktopHostLayer(
  config: DesktopHostConfigValue,
  options: DesktopHostOptions = {},
): Layer.Layer<DesktopHostServices> {
  const ports = localPortsLayer(config, options.ports);
  const coreOptions: HostCoreOptions =
    options.core?.reads !== undefined
      ? options.core
      : {
          ...options.core,
          reads: makeDesktopReadDefinitions(options.readRuntime ?? {}),
        };
  return hostCoreLayer(coreOptions).pipe(Layer.provideMerge(ports));
}
