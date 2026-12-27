import { sdkReadingSchema, type Machine } from "@pe/host-contracts/agent";
import { Effect, Option, RcMap } from "effect";
import { requireHostMount } from "./command-registry.ts";
import { checkoutLayout } from "./desktop-config.ts";
import { readHoldings } from "./holdings-reading.ts";
import type { SdkReading } from "./pe-services.ts";

import {
  docListArgv,
  doctorArgv,
  opListArgv,
  sessionDialogsArgv,
  sessionListArgv,
  sessionLogsArgv,
} from "@pe/host-contracts/pe-revit-contract";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { join } from "node:path";

import { DesktopHostConfig, type HostLane } from "./desktop-config.ts";
import { runPeRevitCliWithConfig, type SdkCliLaunchConfig } from "./local/sdk-cli-step.ts";

export function resolveStartProject(lane: HostLane, sourceRoot: string | null): string | undefined {
  return lane === "dev" && sourceRoot
    ? join(sourceRoot, checkoutLayout.dotnet, "Pe.App", "Pe.App.csproj")
    : undefined;
}

const STATUS_TIMEOUT_MS = 60_000;

function sdkReadingArgs(request: SdkReading): string[] {
  switch (request.read) {
    case "holdings":
      throw Error("Holdings are read from canonical Machine.");
    case "sessions":
      return sessionListArgv({ ...request.session, all: request.all });
    case "doctor":
      return doctorArgv({ deadline: "20s" });
    case "recents":
      return docListArgv({
        recent: true,
        year:
          typeof request.year === "string" && request.year.trim() ? request.year.trim() : undefined,
      });
    case "documents":
      return docListArgv({ ...request.session });
    case "dialogs":
      return sessionDialogsArgv({ ...request.session, all: request.all });
    case "logs":
      return sessionLogsArgv({ ...request.session, tail: request.tail ?? 100 });
    case "ops":
      return opListArgv({ ...request.session, tail: request.tail ?? 100 });
  }
}

const readSdk = Effect.fn("Sdk.reading")(function* (
  config: SdkCliLaunchConfig,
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
  const result = yield* runPeRevitCliWithConfig(config, sdkReadingArgs(request)).pipe(
    Effect.mapError((error) => Error(JSON.stringify({ ok: false, error: String(error) }))),
    Effect.timeoutOption(STATUS_TIMEOUT_MS),
  );
  if (Option.isNone(result)) {
    const id = request.session && "id" in request.session ? request.session.id : undefined;
    const target = id ? ` --id ${id}` : "";
    return yield* Effect.fail(
      Error(
        JSON.stringify({
          ok: false,
          error: `pe-revit session ${request.read}${target} did not answer within ${Math.round(STATUS_TIMEOUT_MS / 1000)}s. The process may still be alive but blocked inside a Revit API call, which only session reset ends.`,
          nextSteps: [
            id
              ? `pe-revit session list --id ${id} --json — read what the SDK actually observes`
              : `pe-revit session list --all --json — read what the SDK actually observes`,
            `pe-revit session reset --id ${id ?? "<id>"} --unsaved keep|discard — recover a wedged session; choose what happens to unsaved work`,
          ],
        }),
      ),
    );
  }
  return yield* Effect.try({
    try: () => {
      const envelope = JSON.parse(result.value);
      if (request.read !== "recents" || envelope.result?.recents) return envelope as unknown;
      throw Error(envelope.diagnostics?.[0]?.detail ?? "Revit sent no recent models list");
    },
    catch: (error) => error,
  });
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
  const readings = yield* RcMap.make({
    lookup: (request: SdkReading) => readSdk(config, request, readMachine),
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
