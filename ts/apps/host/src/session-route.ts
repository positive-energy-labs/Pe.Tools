import { sdkReadingSchema, type Machine } from "@pe/host-contracts/agent";
import { Effect, Option, RcMap } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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
            return { result: { recents: Array.isArray(recents) ? recents : [] } };
          }
          const target = await findSessionPipe(operator, request.session, signal);
          if (!target) return { result: { recents: [] } };
          const cloudRecent = await operator
            .forPipe(target.pipeName, PE_TOOLS_PRODUCT_ID)
            .listCloudRecent({ signal });
          return { result: { recents: cloudRecent.entries } };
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
        case "logs":
        case "ops": {
          const target = await findSessionPipe(operator, request.session, signal);
          return { launchId: target?.launchId ?? null, items: [] };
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
