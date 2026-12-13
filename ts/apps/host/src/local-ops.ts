import { spawnHostChild } from "@pe/host-internal/host-child";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { Effect, FileSystem, Option, Schema } from "effect";
import {
  HOST_CONTRACT_VERSION,
  productPathNames,
  type BridgeStateSnapshot,
  type Lane,
} from "@pe/host-contracts/contracts";
import {
  bridgeSessionsListSchema,
  HostLogTarget,
  type BridgeSessionsListData,
  type HostProbeData,
  type HostLogFileData,
  type HostLogsData,
  type HostLogsRequest,
  type HostShellOpenData,
  type HostShellOpenRequest,
  type HostSessionSummaryData,
} from "@pe/host-contracts/operation-types";
import type { FleetRoster } from "@pe/host-core";
import { readFileStringOrEmpty, statOrNull } from "@pe/host-internal/local-files";
import { LocalOpError } from "@pe/host-internal/local-error";
import type { PeaRuntimeCapabilities } from "@pe/runtime";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import { contentHomesFound } from "./content-roots.ts";
import { processCustody } from "./machine.ts";
import { consoleLogSegments } from "./console-log.ts";

/** Minimal bridge/fleet session status view consumed by host status & session-summary ops. */
export interface HostBridgeSessionView {
  readonly connected: boolean;
  readonly sessionId?: string;
  readonly processId?: number;
  readonly processStartUtcUnixMs?: number | null;
  readonly lane?: Lane | null;
  readonly sourceRoot?: string | null;
  readonly installedRoot?: string | null;
  readonly serviceName?: string | null;
  readonly runtimeMatch?: "verified" | "unknown" | "disconnected" | "refused";
  readonly sdkSessionId?: string | null;
  readonly buildStamp?: string | null;
  readonly state?: BridgeStateSnapshot;
}

/** Project a `@pe/host-core` `FleetRoster` into `HostBridgeSessionView` rows for status/list ops. */
function fleetRosterViews(roster: FleetRoster): readonly HostBridgeSessionView[] {
  return roster.sessions.map((session) => {
    const docs = roster.documents.filter((doc) => doc.sessionId === session.sessionId);
    const active = docs.find((doc) => doc.isActive);
    const lane =
      session.selector.lane === "dev" || session.selector.lane === "installed"
        ? session.selector.lane
        : null;
    return {
      connected: true,
      sessionId: session.sessionId,
      processId: session.process.id,
      processStartUtcUnixMs: session.process.startUtcUnixMs,
      lane,
      sourceRoot: session.selector.sourceRoot,
      installedRoot: session.selector.installedRoot,
      serviceName: session.selector.serviceName,
      runtimeMatch: roster.complete ? "verified" : "unknown",
      sdkSessionId: session.sdkSessionId,
      buildStamp: session.buildStamp,
      state: {
        hasActiveDocument: Boolean(active),
        activeDocumentKey: active?.act.key ?? null,
        activeDocumentTitle: active?.title ?? null,
        activeDocumentPath: active?.path ?? null,
        activeDocumentIsFamilyDocument: active?.isFamilyDocument ?? false,
        activeDocumentIsWorkshared:
          active?.persistence === "local-workshared" ||
          active?.persistence === "cloud" ||
          Boolean(active?.centralPath),
        activeDocumentIsModelInCloud: active?.persistence === "cloud",
        activeDocumentCloudModelGuid: null,
        activeDocumentCloudModelUrn: null,
        activeDocumentCloudProjectGuid: null,
        activeDocumentObservedAtUnixMs: 0,
        revitVersion: String(session.year),
        runtimeFramework: null,
        runtimeAssemblies: [],
        sharedParametersFilename: null,
        ...(roster.lineage?.length ? { documentLineage: roster.lineage } : {}),
        openDocuments: docs.map((doc) => ({
          openId: doc.act.fence.openId,
          key: doc.act.key,
          fence: doc.act.fence,
          title: doc.title,
          kind: doc.isFamilyDocument ? ("family" as const) : ("project" as const),
          persistence: doc.persistence ?? null,
          path: doc.path ?? null,
          centralPath: doc.centralPath ?? null,
          address: doc.address ?? null,
          isFamilyDocument: doc.isFamilyDocument ?? false,
          isWorkshared:
            doc.persistence === "local-workshared" ||
            doc.persistence === "cloud" ||
            Boolean(doc.centralPath),
          isActive: doc.isActive,
          projectHome: doc.projectHome ?? null,
          changeRevision: doc.changeRevision,
          ...(doc.isModified !== undefined ? { isModified: doc.isModified } : {}),
        })),
      } as unknown as BridgeStateSnapshot,
    };
  });
}

/** Status must answer even when the installed manifest is unreadable; the throw belongs to boot. */
function hostVersion(config: Pick<DesktopHostConfigValue, "lane" | "rootPath">): string {
  try {
    return resolveHostVersion(config);
  } catch {
    return "unknown";
  }
}

const RUNTIME_IDENTITY = `pe-host-ts/${process.version}`;

function resolvePeaWorld(config: Pick<DesktopHostConfigValue, "stateTree">) {
  // The agent's working directory, not a home: the id follows the one place Pea works in.
  const root = resolve(config.stateTree().agent);
  return {
    id: `pea:${Buffer.from(root).toString("base64url")}`,
    root,
    storage: { kind: "local-unversioned" },
    isolation: "none",
  } as const;
}

export function getHostStatus(
  bridge: HostBridgeSessionView,
  capabilities?: PeaRuntimeCapabilities,
  runtimeRefusal: string | null = null,
  found: ReturnType<typeof contentHomesFound> = contentHomesFound(),
) {
  return Effect.gen(function* () {
    const config = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
      resolveDesktopHostConfig(),
    );
    return {
      homes: found.homes.map(({ tier, root, found }) => ({ tier, path: root, found })),
      firmHomeNotice: found.firmNotice,
      runtimeMatch: bridge.connected
        ? (bridge.runtimeMatch ?? "unknown")
        : runtimeRefusal
          ? "refused"
          : "disconnected",
      runtimeRefusal,
      bridgeIsConnected: bridge.connected,
      capabilities: capabilities ?? toDesktopCapabilities(config),
      controllerId: "pea",
      disconnectReason: null,
      hostContractVersion: HOST_CONTRACT_VERSION,
      executablePath: config.executablePath,
      lane: config.lane,
      processId: config.processId,
      version: hostVersion(config),
      runtimeIdentity: RUNTIME_IDENTITY,
      serviceName: config.serviceName,
      sourceRoot: config.sourceRoot,
      installedRoot: config.installedRoot,
      world: resolvePeaWorld(config),
    } satisfies HostProbeData;
  });
}

export function getBridgeSessionSummary(roster: FleetRoster, sessionId: string | undefined) {
  const bridge = fleetRosterViews(roster).find((row) => row.sessionId === sessionId) ?? {
    connected: false,
  };
  const s = bridge.state;
  const sharedParametersFilename = s?.sharedParametersFilename ?? null;
  return Effect.succeed({
    buildStamp: bridge.buildStamp ?? null,
    lane: bridge.lane ?? null,
    custody: processCustody(bridge.processId, bridge.processStartUtcUnixMs),
    sdkSessionId: bridge.sdkSessionId ?? null,
    activeDocument:
      s?.hasActiveDocument === true
        ? {
            cloudModelGuid: s.activeDocumentCloudModelGuid ?? null,
            cloudModelUrn: s.activeDocumentCloudModelUrn ?? null,
            cloudProjectGuid: s.activeDocumentCloudProjectGuid ?? null,
            isFamilyDocument: s.activeDocumentIsFamilyDocument,
            isModelInCloud: s.activeDocumentIsModelInCloud,
            isWorkshared: s.activeDocumentIsWorkshared,
            key: s.activeDocumentKey ?? null,
            observedAtUnixMs: s.activeDocumentObservedAtUnixMs,
            path: s.activeDocumentPath ?? null,
            title: s.activeDocumentTitle ?? null,
          }
        : null,
    bridgeIsConnected: bridge.connected,
    openDocumentCount: s?.openDocuments.length ?? 0,
    processId: bridge.processId ?? null,
    revitVersion: s?.revitVersion ?? null,
    runtimeAssemblies: s?.runtimeAssemblies ?? [],
    runtimeFramework: s?.runtimeFramework ?? null,
    sessionId: bridge.sessionId ?? null,
    workbenchResources: {
      parameters: {
        globalStateDirectoryPath: "",
        parameterServiceCacheFiles: [],
        sharedParametersFile: {
          exists: Boolean(sharedParametersFilename),
          label: "Shared parameters file",
          path: sharedParametersFilename,
          provenance: sharedParametersFilename ? "revit-state-sync" : "unavailable",
        },
      },
    },
  } satisfies HostSessionSummaryData);
}

export const listBridgeSessions = Effect.fnUntraced(function* (
  source: Effect.Effect<FleetRoster | readonly HostBridgeSessionView[]>,
): Effect.fn.Return<BridgeSessionsListData> {
  const raw = yield* source;
  const bridgeList = Array.isArray(raw) ? raw : fleetRosterViews(raw as FleetRoster);
  const payload = {
    sessions: bridgeList
      .filter((bridge) => bridge.connected && bridge.sessionId)
      .map((bridge) => ({
        activeDocumentCloudModelGuid: bridge.state?.activeDocumentCloudModelGuid ?? null,
        activeDocumentPath: bridge.state?.activeDocumentPath ?? null,
        activeDocumentTitle: bridge.state?.activeDocumentTitle ?? null,
        activeDocumentIsFamilyDocument: bridge.state?.activeDocumentIsFamilyDocument ?? null,
        // Observation time of the active-document facts — an observation, never computed staleness.
        activeDocumentObservedAtUnixMs: bridge.state?.activeDocumentObservedAtUnixMs ?? null,
        // Observed facts only: the lane/buildStamp the session reported. Never staleness.
        buildStamp: bridge.buildStamp ?? null,
        connected: true,
        lane: bridge.lane ?? null,
        openDocumentCount: bridge.state?.openDocuments.length ?? 0,
        openDocuments: bridge.state?.openDocuments ?? null,
        lineage: bridge.state?.documentLineage ?? null,
        processId: bridge.processId ?? null,
        processStartUtcUnixMs: bridge.processStartUtcUnixMs ?? null,
        revitVersion: bridge.state?.revitVersion ?? null,
        runtimeFramework: bridge.state?.runtimeFramework ?? null,
        custody: processCustody(bridge.processId, bridge.processStartUtcUnixMs),
        sdkSessionId: bridge.sdkSessionId ?? null,
        sessionId: bridge.sessionId!,
      })),
  };
  // Enforce the exact wire contract `environment-state.ts` decodes at the producer seam (D-008).
  Schema.decodeUnknownSync(bridgeSessionsListSchema)(payload);
  return payload;
});

export const tailLogs = Effect.fnUntraced(function* (input: HostLogsRequest) {
  const request = normalizeLogsRequest(input);
  const config = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
    resolveDesktopHostConfig(),
  );
  const files = yield* readRequestedLogFiles(request, config);
  return { files } satisfies HostLogsData;
});

export const openShellPath = Effect.fnUntraced(function* (
  input: HostShellOpenRequest,
  launch: (path: string) => Promise<void> = launchWithDefaultHandler,
) {
  const requestedPath = input.path.trim();
  if (!requestedPath || !isAbsolute(requestedPath))
    return yield* Effect.fail(new LocalOpError("host.shell.open", "path must be absolute", 400));

  const path = normalize(requestedPath);
  if (!(yield* statOrNull(path, "host.shell.open")))
    return yield* Effect.fail(
      new LocalOpError("host.shell.open", `path does not exist: ${path}`, 404),
    );

  yield* Effect.tryPromise({
    try: () => launch(path),
    catch: (error) =>
      new LocalOpError("host.shell.open", `default handler failed for ${path}: ${String(error)}`),
  });
  return { opened: true, path } satisfies HostShellOpenData;
});

function launchWithDefaultHandler(path: string): Promise<void> {
  const [command, args] =
    process.platform === "win32"
      ? ["explorer.exe", [path]]
      : process.platform === "darwin"
        ? ["open", [path]]
        : ["xdg-open", [path]];
  return new Promise((resolve, reject) => {
    const child = spawnHostChild("Default file handler", command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.removeAllListeners("error");
      child.unref();
      resolve();
    });
  });
}

function normalizeLogsRequest(input: HostLogsRequest): HostLogsRequest {
  return {
    target: input.target,
    tailLineCount: Math.max(Math.trunc(input.tailLineCount), 1),
  };
}

function readRequestedLogFiles(
  request: HostLogsRequest,
  config: Pick<DesktopHostConfigValue, "rootPath">,
): Effect.Effect<HostLogFileData[], LocalOpError, FileSystem.FileSystem> {
  const logs = productLogPaths(config);
  switch (request.target) {
    case HostLogTarget.Host:
      return Effect.all([readLogFile("host", logs.hostLogPath, request.tailLineCount)]);
    case HostLogTarget.Revit:
      return Effect.all([readLogFile("revit", logs.revitAppLogPath, request.tailLineCount)]);
    case HostLogTarget.All:
      return Effect.all([
        readLogFile("host", logs.hostLogPath, request.tailLineCount),
        readLogFile("revit", logs.revitAppLogPath, request.tailLineCount),
      ]);
    default:
      return Effect.all([
        readLogFile("host", logs.hostLogPath, request.tailLineCount),
        readLogFile("revit", logs.revitAppLogPath, request.tailLineCount),
      ]);
  }
}

const readLogFile = Effect.fnUntraced(function* (
  label: string,
  filePath: string,
  tailLineCount: number,
) {
  const paths = label === "host" ? consoleLogSegments(filePath) : [filePath];
  let lines: string[] = [];
  for (const path of paths) {
    const text = yield* readFileStringOrEmpty(path, "logs.tail");
    if (text) lines = [...splitLogLines(text), ...lines];
    if (lines.length >= tailLineCount) break;
  }
  return {
    label,
    filePath,
    lines: lines.slice(Math.max(0, lines.length - tailLineCount)),
  } satisfies HostLogFileData;
});

function splitLogLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function productLogPaths(config: Pick<DesktopHostConfigValue, "rootPath">) {
  const rootPath = join(config.rootPath, productPathNames.logsDirectoryName);
  return {
    hostLogPath: join(rootPath, productPathNames.hostLogFileName),
    revitAppLogPath: join(rootPath, productPathNames.revitAppLogFileName),
  };
}
