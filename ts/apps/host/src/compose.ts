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
  Refused,
  hostCoreLayer,
  PagePreviewCapturer,
  RevitTransport,
  RhvacRunner,
  type CorePorts,
  type CoreServices,
  type HostCoreOptions,
  type RouteContribution,
  type StepContribution,
  type ToolContribution,
} from "@pe/host-core";
import { Effect, Layer, Option } from "effect";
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
import { PictureCaptureStore } from "./captures-route.ts";
import { nativeOutputLayer } from "./native-output.ts";
import { makeDesktopReadDefinitions, type DesktopReadRuntime } from "./reads/desktop-reads.ts";

/** Desktop-only services provided beside the 9 portable `CorePorts`. */
type DesktopOnlyServices =
  | DesktopBlobStore
  | PictureCaptureStore
  | DesktopHostConfig
  | PagePreviewCapturer
  | RhvacRunner;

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
  const readRuntime = options.readRuntime ?? {};
  const projectPointer =
    options.core?.homeRead?.projectPointer ??
    ((document) =>
      readRuntime.fleet
        ? readRuntime.fleet.roster.pipe(
            Effect.map((roster) => {
              const found = roster.documents.find((d) => d.act.key === document)?.projectHome;
              return found ? Option.some(found) : Option.none<string>();
            }),
          )
        : Effect.succeed(Option.none<string>()));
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
    homeRead: {
      ...options.core?.homeRead,
      projectPointer,
    },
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
