import {
  capabilityRecentSchema,
  sdkReadingSchema,
  type CapabilityRecent,
  type Machine,
} from "@pe/host-contracts/agent";
import type { CloudDocEntry, OpEnvelope } from "@pe/revit-client/protocol";
import { Effect, Option, RcMap } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { requireHostMount } from "./command-registry.ts";
import {
  checkoutLayout,
  DesktopHostConfig,
  type DesktopHostConfigValue,
  type HostLane,
} from "./desktop-config.ts";
import { readHoldings } from "./holdings-reading.ts";
import {
  findPeProduct,
  PE_TOOLS_PRODUCT_ID,
  RevitOperatorClient,
  type RevitOperatorService,
} from "./local/revit-transport.ts";
import type { SdkReading } from "./pe-services.ts";

export function resolveStartProject(lane: HostLane, sourceRoot: string | null): string | undefined {
  return lane === "dev" && sourceRoot
    ? join(sourceRoot, checkoutLayout.dotnet, "Pe.App", "Pe.App.csproj")
    : undefined;
}

const STATUS_TIMEOUT_MS = 60_000;

type SdkSessionSelector = Extract<SdkReading, { session?: unknown }>["session"];

function resolveSdkStateRoot(config: DesktopHostConfigValue): string {
  if (config.revitState.kind === "isolated") return config.revitState.stateRoot;
  const fromEnv =
    process.env.PE_REVIT_STATE_ROOT?.trim() || process.env.PE_SDK_STATE_ROOT?.trim() || "";
  if (fromEnv) return fromEnv;
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Pe.Revit.Sdk");
  }
  return join(homedir(), ".local", "share", "Pe.Revit.Sdk");
}

function parseCloudPathMeta(rawPath: string): {
  readonly isCloud: boolean;
  readonly region: string | null;
  readonly projectGuid: string | null;
  readonly modelGuid: string | null;
  readonly title: string;
} {
  const cloud = /^cld:\/\/([^/]+)\/\{([^}]+)\}[^/]*\/\{([^}]+)\}([^/]+?)(?:\.rvt)?$/i.exec(rawPath);
  if (cloud) {
    return {
      isCloud: true,
      region: cloud[1]!,
      projectGuid: cloud[2]!,
      modelGuid: cloud[3]!,
      title: decodeURIComponent(cloud[4]!),
    };
  }
  const leaf = rawPath.split(/[\\/]/).pop() ?? rawPath;
  return {
    isCloud: rawPath.toLowerCase().startsWith("cld://"),
    region: null,
    projectGuid: null,
    modelGuid: null,
    title: leaf.replace(/\.(?:rvt|rfa|rte)$/i, "") || leaf,
  };
}

export function cloudDocEntryToCapabilityRecent(
  entry: CloudDocEntry,
  rank: number,
): CapabilityRecent {
  const leaf = basename(entry.localPath).replace(/\.(?:rvt|rfa)$/i, "");
  const title = entry.title?.trim() || leaf || entry.modelGuid;
  const cloudPath =
    entry.region && entry.projectGuid && entry.modelGuid
      ? `cld://${entry.region}/{${entry.projectGuid}}p/{${entry.modelGuid}}${encodeURIComponent(title)}.rvt`
      : entry.localPath;
  return capabilityRecentSchema.parse({
    title,
    path: cloudPath,
    isCloud: true,
    region: entry.region ?? null,
    projectGuid: entry.projectGuid,
    modelGuid: entry.modelGuid,
    year: entry.revitMajorYear,
    savedYear: entry.revitMajorYear,
    rank,
  });
}

async function readRevitIniRecents(appDataRoot?: string): Promise<CapabilityRecent[]> {
  const base =
    appDataRoot ??
    process.env.PE_REVIT_APPDATA?.trim() ??
    (process.platform === "win32" ? process.env.APPDATA : undefined);
  if (!base) return [];
  const revitDir = join(base, "Autodesk", "Revit");
  const entries = await readdir(revitDir, { withFileTypes: true }).catch(() => []);
  const results: CapabilityRecent[] = [];
  for (const dir of entries) {
    if (!dir.isDirectory()) continue;
    const yearMatch = /^Autodesk Revit (\d{4})$/i.exec(dir.name);
    if (!yearMatch) continue;
    const year = Number.parseInt(yearMatch[1]!, 10);
    const iniPath = join(revitDir, dir.name, "Revit.ini");
    const raw = await readFile(iniPath, "utf8").catch(() => null);
    if (!raw) continue;
    let inRecentSection = false;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith(";")) continue;
      if (line.startsWith("[") && line.endsWith("]")) {
        inRecentSection = line.toLowerCase() === "[recent file list]";
        continue;
      }
      if (!inRecentSection) continue;
      const fileMatch = /^File(\d+)\s*=\s*(.+)$/i.exec(line);
      if (!fileMatch) continue;
      const rank = Number.parseInt(fileMatch[1]!, 10);
      const filePath = fileMatch[2]!.trim();
      if (!filePath || !Number.isFinite(rank)) continue;
      const meta = parseCloudPathMeta(filePath);
      const parsed = capabilityRecentSchema.safeParse({
        title: meta.title,
        path: filePath,
        isCloud: meta.isCloud,
        region: meta.region,
        projectGuid: meta.projectGuid,
        modelGuid: meta.modelGuid,
        year,
        savedYear: meta.isCloud ? null : year,
        rank,
      });
      if (parsed.success) results.push(parsed.data);
    }
  }
  return results;
}

function mergeRecents(
  localRecents: readonly CapabilityRecent[],
  cloudRecents: readonly CapabilityRecent[],
): CapabilityRecent[] {
  const seen = new Set<string>();
  const merged: CapabilityRecent[] = [];
  for (const row of [...localRecents, ...cloudRecents]) {
    const dedupeKey =
      row.isCloud && row.projectGuid && row.modelGuid
        ? `cloud:${row.projectGuid.toLowerCase()}:${row.modelGuid.toLowerCase()}`
        : `path:${row.path.replace(/\//g, "\\").toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    merged.push(row);
  }
  return merged.sort((a, b) => a.rank - b.rank || b.year - a.year);
}

async function readSessionLogs(
  stateRoot: string,
  launchId: string,
  tail: number,
): Promise<{
  readonly launchId: string;
  readonly sessionDir: string | null;
  readonly logFiles: readonly string[];
  readonly tailLines: readonly string[];
  readonly items: readonly string[];
}> {
  const sessionDir = join(stateRoot, "sessions", launchId);
  const entries = await readdir(sessionDir, { withFileTypes: true }).catch(() => null);
  if (!entries) {
    return { launchId, sessionDir: null, logFiles: [], tailLines: [], items: [] };
  }
  const logFiles = entries
    .filter((entry) => entry.isFile() && /\.(?:log|txt|journal)$/i.test(entry.name))
    .map((entry) => join(sessionDir, entry.name))
    .sort();
  const allLines: string[] = [];
  for (const file of logFiles) {
    const content = await readFile(file, "utf8").catch(() => "");
    if (!content) continue;
    for (const line of content.split(/\r?\n/)) {
      if (line.length > 0) allLines.push(line);
    }
  }
  const tailLines = tail > 0 ? allLines.slice(-tail) : [];
  return { launchId, sessionDir, logFiles, tailLines, items: tailLines };
}

async function readDurableOps(stateRoot: string, limit?: number): Promise<readonly OpEnvelope[]> {
  const productsDir = join(stateRoot, "products");
  const products = await readdir(productsDir, { withFileTypes: true }).catch(() => []);
  const envelopes: OpEnvelope[] = [];
  for (const prod of products) {
    if (!prod.isDirectory()) continue;
    const claimsDir = join(productsDir, prod.name, "claims");
    const shards = await readdir(claimsDir, { withFileTypes: true }).catch(() => []);
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const reqDirs = await readdir(join(claimsDir, shard.name), { withFileTypes: true }).catch(
        () => [],
      );
      for (const reqDir of reqDirs) {
        if (!reqDir.isDirectory()) continue;
        const folder = join(claimsDir, shard.name, reqDir.name);
        const [admitRaw, terminalRaw] = await Promise.all([
          readFile(join(folder, "admit.json"), "utf8").catch(() => null),
          readFile(join(folder, "terminal.json"), "utf8").catch(() => null),
        ]);
        if (!admitRaw && !terminalRaw) continue;
        try {
          const admit = admitRaw ? (JSON.parse(admitRaw) as Record<string, unknown>) : null;
          const terminal = terminalRaw
            ? (JSON.parse(terminalRaw) as Record<string, unknown>)
            : null;
          const merged = {
            ...(admit ?? {}),
            ...(terminal ?? {}),
            ...(admit?.opName ? { opName: admit.opName } : {}),
            ...(admit?.productId ? { productId: admit.productId } : {}),
            ...(admit?.requestId ? { requestId: admit.requestId } : {}),
            ...(admit?.requestDigest ? { requestDigest: admit.requestDigest } : {}),
            ...(admit?.effectClass ? { effectClass: admit.effectClass } : {}),
            ...(admit?.admittedAtUtc ? { admittedAtUtc: admit.admittedAtUtc } : {}),
          } as Partial<OpEnvelope>;
          if (typeof merged.requestId === "string" && typeof merged.opName === "string") {
            if (!merged.productId || merged.productId === PE_TOOLS_PRODUCT_ID) {
              envelopes.push(merged as OpEnvelope);
            }
          }
        } catch {}
      }
    }
  }
  envelopes.sort((a, b) => {
    const timeA = Date.parse(a.settledAtUtc ?? a.admittedAtUtc ?? "") || 0;
    const timeB = Date.parse(b.settledAtUtc ?? b.admittedAtUtc ?? "") || 0;
    return timeB - timeA || a.requestId.localeCompare(b.requestId);
  });
  return limit && limit > 0 ? envelopes.slice(0, limit) : envelopes;
}

async function findSessionPipe(
  operator: RevitOperatorService,
  selection: SdkSessionSelector | undefined,
  signal?: AbortSignal,
): Promise<{ readonly pipeName: string; readonly pid?: number; readonly launchId: string } | null> {
  const sessions = await operator.listSessions(undefined, signal);
  const match = sessions.find((s) => {
    if (s.state === "stopped" || s.state === "failed") return false;
    if (!selection) return true;
    if ("id" in selection) return s.launchId === selection.id;
    return s.process?.pid === selection.pid;
  });
  if (!match) return null;
  const product = findPeProduct(match);
  if (!product?.pipeName) return null;
  return { pipeName: product.pipeName, pid: match.process?.pid, launchId: match.launchId };
}

async function resolveSessionLaunchId(
  operator: RevitOperatorService,
  selection: SdkSessionSelector | undefined,
  signal?: AbortSignal,
): Promise<string | null> {
  if (selection && "id" in selection) return selection.id;
  const sessions = await operator.listSessions(undefined, signal).catch(() => []);
  const match = sessions.find((s) => {
    if (!selection) return s.state !== "stopped" && s.state !== "failed";
    return s.process?.pid === selection.pid;
  });
  return match?.launchId ?? sessions[0]?.launchId ?? null;
}

const readSdk = Effect.fn("Sdk.reading")(function* (
  config: DesktopHostConfigValue,
  operator: RevitOperatorService,
  request: SdkReading,
  readMachine: () => Machine,
) {
  if (request.read === "holdings")
    return yield* Effect.try({
      try: () => readHoldings(readMachine(), request),
      catch: (error) => error,
    });
  if (config.revitState.kind === "isolated" && request.read === "doctor")
    return yield* Effect.fail(
      Error("Machine Revit diagnostics are unavailable in an isolated home."),
    );

  const run = Effect.tryPromise({
    try: async (signal): Promise<unknown> => {
      switch (request.read) {
        case "sessions": {
          const all = await operator.listSessions(undefined, signal);
          const filtered = request.session
            ? all.filter((s) =>
                "id" in request.session!
                  ? s.launchId === request.session!.id
                  : s.process?.pid === request.session!.pid,
              )
            : all;
          return { sessions: filtered };
        }
        case "doctor": {
          const [installs, sessions] = await Promise.all([
            operator.listRevitInstalls(undefined, signal).catch(() => []),
            operator.listSessions(undefined, signal),
          ]);
          const revitYears = [
            ...new Set(
              [
                ...installs.map((install) => install.majorYear),
                ...sessions.map((s) => s.revitMajorYear),
              ].filter(Number.isInteger),
            ),
          ].sort((a, b) => a - b);
          return {
            revitYears,
            sessionsCount: sessions.length,
          };
        }
        case "recents": {
          if (config.revitState.kind === "isolated") {
            const raw = await readFile(config.revitState.recentsFile, "utf8").catch(() => null);
            const recents = raw ? (JSON.parse(raw) as unknown) : [];
            const valid = Array.isArray(recents)
              ? recents.flatMap((row) => {
                  const parsed = capabilityRecentSchema.safeParse(row);
                  return parsed.success ? [parsed.data] : [];
                })
              : [];
            return { result: { recents: valid } };
          }
          const localRecents = await readRevitIniRecents();
          let cloudRecents: CapabilityRecent[] = [];
          try {
            const target = await findSessionPipe(operator, request.session, signal);
            if (target) {
              const res = await operator
                .forPipe(target.pipeName, PE_TOOLS_PRODUCT_ID)
                .listCloudRecent({ signal });
              cloudRecents = res.entries.map((entry, idx) =>
                cloudDocEntryToCapabilityRecent(entry, localRecents.length + idx + 1),
              );
            }
          } catch (error) {
            if (localRecents.length === 0) throw error;
          }
          return { result: { recents: mergeRecents(localRecents, cloudRecents) } };
        }
        case "documents": {
          const target = await findSessionPipe(operator, request.session, signal);
          if (!target) throw new Error("No matching active Revit session found.");
          const { documents } = await operator
            .forPipe(target.pipeName, PE_TOOLS_PRODUCT_ID)
            .listDocs(signal);
          return { launchId: target.launchId, documents };
        }
        case "dialogs": {
          if (request.session && "pid" in request.session) {
            return await operator.seatDialogs(request.session.pid, signal);
          }
          const target = await findSessionPipe(operator, request.session, signal);
          if (!target?.pid) return { dialogs: [] };
          return await operator.seatDialogs(target.pid, signal);
        }
        case "logs": {
          const launchId = await resolveSessionLaunchId(operator, request.session, signal);
          if (!launchId) {
            return { launchId: null, sessionDir: null, logFiles: [], tailLines: [], items: [] };
          }
          return await readSessionLogs(resolveSdkStateRoot(config), launchId, request.tail ?? 100);
        }
        case "ops": {
          const launchId = await resolveSessionLaunchId(operator, request.session, signal);
          const operations = await readDurableOps(resolveSdkStateRoot(config), request.tail);
          return {
            launchId,
            productId: PE_TOOLS_PRODUCT_ID,
            operations,
            items: operations,
          };
        }
      }
    },
    catch: (error) => Error(JSON.stringify({ ok: false, error: String(error) })),
  }).pipe(Effect.timeoutOption(STATUS_TIMEOUT_MS));

  const result = yield* run;
  if (Option.isNone(result)) {
    const id = request.session && "id" in request.session ? request.session.id : undefined;
    return yield* Effect.fail(
      Error(
        JSON.stringify({
          ok: false,
          error: `Revit SDK reading '${request.read}'${id ? ` (${id})` : ""} did not answer within ${Math.round(STATUS_TIMEOUT_MS / 1000)}s.`,
        }),
      ),
    );
  }
  return result.value;
});

const ALLOWED_QUERY_KEYS = new Set([
  "read",
  "session",
  "year",
  "all",
  "tail",
  "key",
  "limit",
  "cursor",
  "section",
]);

function decodeReading(url: string) {
  const query = new URL(url, "http://host").searchParams;
  if ([...query.keys()].some((key) => !ALLOWED_QUERY_KEYS.has(key)))
    throw Error("Unknown SDK reading field; session accepts an id-or-pid object");
  return sdkReadingSchema.parse({
    kind: "sdk",
    read: query.get("read"),
    ...(query.has("section") ? { section: query.get("section") } : {}),
    ...(query.has("key") ? { key: query.get("key") } : {}),
    ...(query.has("limit") ? { limit: Number(query.get("limit")) } : {}),
    ...(query.has("cursor") ? { cursor: query.get("cursor") } : {}),
    ...(query.has("tail") ? { tail: Number(query.get("tail")) } : {}),
    ...(query.has("session") ? { session: JSON.parse(query.get("session")!) } : {}),
    ...(query.has("year") ? { year: query.get("year") } : {}),
    ...(query.has("all") ? { all: query.get("all") === "true" } : {}),
  });
}

export const makeSdkReadings = Effect.fn("Sdk.readings")(function* (readMachine: () => Machine) {
  const config = yield* DesktopHostConfig;
  const operator = yield* RevitOperatorClient;
  const readings = yield* RcMap.make({
    lookup: (request: SdkReading) => readSdk(config, operator, request, readMachine),
  });
  return (request: SdkReading) => Effect.scoped(RcMap.get(readings, request));
});

export const instancesReadingsRoute = (read: Effect.Success<ReturnType<typeof makeSdkReadings>>) =>
  HttpRouter.add(...requireHostMount("GET", "/instances/readings", "Reading").address, (req) =>
    Effect.try({ try: () => decodeReading(req.url), catch: (error) => error }).pipe(
      Effect.flatMap(read),
      Effect.map((value) => Response.jsonUnsafe(value)),
      Effect.catch((error) =>
        Effect.succeed(Response.jsonUnsafe({ error: String(error) }, { status: 503 })),
      ),
    ),
  );
