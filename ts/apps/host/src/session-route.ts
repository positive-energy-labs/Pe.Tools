import { requireHostMount } from "./command-registry.ts";
import { readHoldings } from "./holdings-reading.ts";
import { Effect, Option } from "effect";
import { NodeServices } from "@effect/platform-node";
import { Demand, type DemandValue } from "@pe/runtime";
import { canonicalRouteInput, type Machine, type SdkReading } from "@pe/host-contracts/agent";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { join } from "node:path";
import {
  docListArgv,
  doctorArgv,
  opListArgv,
  sessionDialogsArgv,
  sessionListArgv,
  sessionLogsArgv,
} from "@pe/host-contracts/pe-revit-contract";
import { checkoutLayout } from "@pe/host-contracts/node/service-identity";
import { runHostChild } from "@pe/host-internal/host-child";
import { hostRevitState, type HostLane } from "./host-ownership.ts";
import { peRevitLauncher, validatePeRevitEnvelope, withStderr } from "./pe-revit-launch.ts";
import { homeSdkRequest } from "./revit-home.ts";

/** Dev/prod payload routing: the host lane decides whether `session start` passes `--project`. */
export function resolveStartProject(lane: HostLane, sourceRoot: string | null): string | undefined {
  return lane === "dev" && sourceRoot
    ? join(sourceRoot, checkoutLayout.dotnet, "Pe.App", "Pe.App.csproj")
    : undefined;
}

const STATUS_TIMEOUT_MS = 60_000;

export const runPeRevitCli = (args: readonly string[]) =>
  Effect.gen(function* () {
    const launch = peRevitLauncher();
    const request = yield* Effect.tryPromise({
      try: async () => {
        if (hostRevitState.kind === "machine") return { kind: "sdk" as const, args };
        if (args[0] === "bootstrap")
          throw Error(
            "Align Revit add-ins from the machine host. This home's census is scoped to its own sessions.",
          );
        return homeSdkRequest(hostRevitState.recentsFile, args);
      },
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });
    if (request.kind === "local")
      return JSON.stringify({ result: { recents: request.value.result.recents } });
    const { stdout, stderr } = yield* runHostChild(launch.cmd, [...launch.args, ...request.args], {
      cwd: launch.cwd,
      env: launch.env,
    });
    return yield* Effect.try({
      try: () => validatePeRevitEnvelope(stdout, request.args, launch),
      catch: (error) => withStderr(error, stderr),
    });
  });

function sdkReadingArgs(request: SdkReading): string[] {
  switch (request.read) {
    case "holdings":
      throw Error("Holdings are read from canonical Machine.");
    case "sessions":
      return sessionListArgv({ ...request.session, all: request.all });
    case "doctor":
      return doctorArgv({ deadline: new Date(Date.now() + 20_000).toISOString() });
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

const sdkReads = new Demand();

export function observeSdkReading(
  request: SdkReading,
  readMachine: () => Machine,
  accept: (value: DemandValue<unknown>) => void,
  subscribe: (notify: () => void) => () => void = () => () => {},
) {
  return sdkReads.observe(
    canonicalRouteInput(request),
    async () => {
      if (request.read === "holdings") return readHoldings(readMachine(), request);
      if (hostRevitState.kind === "isolated" && request.read === "doctor")
        throw Error("Machine Revit diagnostics are unavailable in an isolated home.");
      const args = sdkReadingArgs(request);
      // effect-edge: island, phase 5
      const outcome = await Effect.runPromise(
        Effect.result(
          runPeRevitCli(args).pipe(
            Effect.timeoutOption(STATUS_TIMEOUT_MS),
            Effect.provide(NodeServices.layer),
          ),
        ),
      );
      if (outcome._tag === "Failure")
        throw Error(JSON.stringify({ ok: false, error: String(outcome.failure) }));
      if (Option.isNone(outcome.success)) {
        const id = request.session && "id" in request.session ? request.session.id : undefined;
        const target = id ? ` --id ${id}` : "";
        throw Error(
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
        );
      }
      return JSON.parse(outcome.success.value) as unknown;
    },
    (notify) => {
      const release = subscribe(notify);
      // Starting, unresponsive, and graveyard sessions have no SSE stream; keep periodic
      // census refresh for `read: "sessions"` while an observer holds `/instances/readings`.
      const timer = request.read === "sessions" ? setInterval(notify, 5_000) : undefined;
      return () => {
        release();
        if (timer) clearInterval(timer);
      };
    },
    accept,
  );
}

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

export const instancesReadingsRoute = (readMachine: () => Machine) =>
  HttpRouter.add(...requireHostMount("GET", "/instances/readings", "Reading").address, (req) =>
    Effect.tryPromise(async () => {
      const { sdkReadingSchema } = await import("@pe/host-contracts/agent");
      const query = new URL(req.url, "http://host").searchParams;
      if ([...query.keys()].some((key) => !ALLOWED_QUERY_KEYS.has(key)))
        throw Error("Unknown SDK reading field; session accepts an id-or-pid object");
      const request = sdkReadingSchema.parse({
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
      const value = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          release();
          reject(Error("SDK reading timed out"));
        }, STATUS_TIMEOUT_MS + 1000);
        const release = observeSdkReading(request, readMachine, (result) => {
          clearTimeout(timer);
          release();
          if ("error" in result) reject(Error(result.error));
          else resolve(result.value);
        });
      });
      return Response.jsonUnsafe(value);
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed(Response.jsonUnsafe({ error: String(error) }, { status: 503 })),
      ),
    ),
  );
