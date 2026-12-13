import { productPathNames } from "@pe/host-contracts/contracts";
import {
  bridgeSessionsListSchema,
  HostLogTarget,
  type BridgeSessionsListData,
} from "@pe/host-contracts/operation-types";
import { spawnHostChild } from "@pe/host-internal/host-child";
import { Effect, FileSystem, Option, Schema } from "effect";
import { isAbsolute, join, normalize, resolve } from "node:path";

import type { FleetRoster } from "@pe/host-core";
import { LocalOpError } from "@pe/host-internal/local-error";
import { readFileStringOrEmpty, statOrNull } from "@pe/host-internal/local-files";
import type { PeaRuntimeCapabilities } from "@pe/runtime";
import { consoleLogSegments } from "./console-log.ts";
import { contentHomesFound } from "./content-roots.ts";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import { processCustody } from "./machine.ts";

import type { TsOnlyOperationSchemas } from "@pe/host-contracts/operation-types";

type Request<
  K extends "aps.auth.token" | "host.shell.open" | "logs.tail" | "pod.runs" | "pod.member.compose",
> = TsOnlyOperationSchemas[K]["request"]["Type"];
type Data<K extends keyof TsOnlyOperationSchemas> = TsOnlyOperationSchemas[K]["response"]["Type"];

export type ApsTokenRequest = Request<"aps.auth.token">;
type HostLogsData = Data<"logs.tail">;
export type HostLogFileData = HostLogsData["files"][number];
export type HostLogsRequest = Request<"logs.tail">;
export type HostShellOpenRequest = Request<"host.shell.open">;
type HostShellOpenData = Data<"host.shell.open">;
export type MemberIssue = Data<"pod.member.compose">["diagnostics"][number];
export type PodRunsRequest = Request<"pod.runs">;
export type PodReceipt = NonNullable<Data<"pod.runs">["runs"][number]["receipt"]>;
export type PodRunSource = NonNullable<Data<"pod.runs">["runs"][number]["source"]>;
export type PodMemberComposeRequest = Request<"pod.member.compose">;

// 58: host.ops.catalog answers { hostContractVersion, keys }; the generated catalog owns every row.
export const HOST_CONTRACT_VERSION = 58 as const;

/** Same process incarnation across SDK census observations and native receipts. */
export async function computeBridgeSessionId(identity: {
  readonly processId: number;
  readonly processStartUtcUnixMs?: number | null;
}): Promise<string | null> {
  const start = identity.processStartUtcUnixMs;
  if (typeof start !== "number" || !Number.isFinite(start) || start <= 0) return null;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${identity.processId}:${start}`),
  );
  return `session-${Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** The SDK calls the source payload `checkout`; only presentation calls it `dev`. */
export type Lane = import("./desktop-config.ts").HostLane;

type FleetSession = FleetRoster["sessions"][number];
type FleetDocument = FleetRoster["documents"][number];

const laneOf = ({ selector }: FleetSession) =>
  selector.lane === "dev" || selector.lane === "installed" ? selector.lane : null;

const isWorkshared = (doc: FleetDocument) =>
  doc.persistence === "local-workshared" || doc.persistence === "cloud" || Boolean(doc.centralPath);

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
  bridge: { connected: boolean; runtimeMatch?: "verified" | "unknown" },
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
    } satisfies Data<"host.status">;
  });
}

export function getBridgeSessionSummary(roster: FleetRoster, sessionId: string | undefined) {
  const session = roster.sessions.find((row) => row.sessionId === sessionId);
  const docs = session ? roster.documents.filter((doc) => doc.sessionId === session.sessionId) : [];
  const active = docs.find((doc) => doc.isActive);
  return Effect.succeed({
    buildStamp: session?.buildStamp ?? null,
    lane: session ? laneOf(session) : null,
    custody: processCustody(session?.process.id, session?.process.startUtcUnixMs),
    sdkSessionId: session?.sdkSessionId ?? null,
    activeDocument: active
      ? {
          cloudModelGuid: null,
          cloudModelUrn: null,
          cloudProjectGuid: null,
          isFamilyDocument: active.isFamilyDocument ?? false,
          isModelInCloud: active.persistence === "cloud",
          isWorkshared: isWorkshared(active),
          key: active.act.key,
          observedAtUnixMs: 0,
          path: active.path ?? null,
          title: active.title ?? null,
        }
      : null,
    bridgeIsConnected: session !== undefined,
    openDocumentCount: docs.length,
    processId: session?.process.id ?? null,
    revitVersion: session ? String(session.year) : null,
    runtimeAssemblies: [],
    runtimeFramework: null,
    sessionId: session?.sessionId ?? null,
    workbenchResources: {
      parameters: {
        globalStateDirectoryPath: "",
        parameterServiceCacheFiles: [],
        sharedParametersFile: {
          exists: false,
          label: "Shared parameters file",
          path: null,
          provenance: "unavailable",
        },
      },
    },
  } satisfies Data<"bridge.sessions.summary">);
}

export const listBridgeSessions = Effect.fnUntraced(function* (
  source: Effect.Effect<FleetRoster>,
): Effect.fn.Return<BridgeSessionsListData> {
  const roster = yield* source;
  const payload = {
    sessions: roster.sessions
      .filter((session) => session.sessionId)
      .map((session) => {
        const docs = roster.documents.filter((doc) => doc.sessionId === session.sessionId);
        const active = docs.find((doc) => doc.isActive);
        return {
          activeDocumentCloudModelGuid: null,
          activeDocumentPath: active?.path ?? null,
          activeDocumentTitle: active?.title ?? null,
          activeDocumentIsFamilyDocument: active?.isFamilyDocument ?? false,
          activeDocumentObservedAtUnixMs: 0,
          buildStamp: session.buildStamp ?? null,
          connected: true,
          lane: laneOf(session),
          openDocumentCount: docs.length,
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
            isWorkshared: isWorkshared(doc),
            isActive: doc.isActive,
            projectHome: doc.projectHome ?? null,
            changeRevision: doc.changeRevision,
            ...(doc.isModified !== undefined ? { isModified: doc.isModified } : {}),
          })),
          lineage: roster.lineage?.length ? roster.lineage : null,
          processId: session.process.id,
          processStartUtcUnixMs: session.process.startUtcUnixMs ?? null,
          revitVersion: String(session.year),
          runtimeFramework: null,
          custody: processCustody(session.process.id, session.process.startUtcUnixMs),
          sdkSessionId: session.sdkSessionId ?? null,
          sessionId: session.sessionId,
        };
      }),
  };
  // Enforce the exact wire contract at the producer seam (D-008).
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
