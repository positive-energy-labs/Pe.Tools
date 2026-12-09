import { requireHostMount } from "./command-registry.ts";
import { readHoldings } from "./holdings-reading.ts";
import { Effect, Option } from "effect";
import { NodeServices } from "@effect/platform-node";
import { Demand, type DemandValue } from "@pe/runtime";
import {
  canonicalRouteInput,
  type SdkSessionSelection,
  type SdkReading,
  type Machine,
} from "@pe/agent-contracts";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { join } from "node:path";
import {
  docListArgv,
  doctorArgv,
  sessionDialogsArgv,
  sessionListArgv,
  sessionLogsArgv,
  opListArgv,
} from "@pe/host-contracts/pe-revit-contract";
import { checkoutLayout } from "@pe/host-contracts/service-identity";
import { hostRevitState, type HostLane } from "./host-ownership.ts";
import { peRevitLauncher, validatePeRevitEnvelope, withStderr } from "./pe-revit-launch.ts";
import { runHostChild } from "@pe/host-internal/host-child";
import { homeSdkRequest } from "./revit-home.ts";

/**
 * Control plane for Revit sessions — NOT a catalog op. Session lifecycle belongs to the SDK
 * (`pe-revit session …` is the only implementation); this plain HTTP route is a THIN RELAY so a
 * browser can reach it. It shells the CLI through the GENERATED argv builders
 * (`@pe/host-contracts/pe-revit-contract`, vendored from the SDK and drift-guarded by
 * `pe-revit doctor`'s `ts-client-drift`) and hands the CLI's envelope back untouched.
 *
 * Untouched is the whole contract. This file forges NO envelope of its own: every state, code,
 * diagnostic and nextStep a caller sees is the SDK's, so the browser and an agent running
 * `pe-revit session list` read the same words. A hung CLI is the one
 * thing we cannot relay (no
 * envelope was ever produced) and is reported as a plain 504, not as a hand-made `unresponsive`
 * result that would look like an SDK verdict without being one.
 *
 * Holdings pages derive from canonical SDK-probed Machine; they are not SDK envelopes.
 * /instances/readings and the shared Reading owner relay other SDK reads. Lifecycle mutations are
 * host-admitted Instances actions (instances-actions.ts).
 */

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Dev/prod payload routing: the HOST LANE decides which payload a session runs — the caller never
 * chooses source vs installed. A source-linked (dev) host starts sessions from its own checkout's
 * Pe.App project; an installed-lane host omits `--project` entirely, because a project-less
 * `session start` IS the installed lane (the `--installed <payload>` flag is gone — lane is
 * payload SOURCE, derived, never named by the caller). `sourceRoot` is the checkout root.
 */
export function resolveStartProject(lane: HostLane, sourceRoot: string | null): string | undefined {
  return lane === "dev" && sourceRoot
    ? join(sourceRoot, checkoutLayout.dotnet, "Pe.App", "Pe.App.csproj")
    : undefined;
}

/** GET (list) CLI args; `id` narrows to one session, `all` includes the graveyard. */
function sessionStatusArgs(session?: SdkSessionSelection, all = false): string[] {
  return sessionListArgv({ ...session, all });
}

type SessionCliRunner<R = never> = (args: readonly string[]) => Effect.Effect<string, unknown, R>;

type SessionCliOutcome = { readonly status: number; readonly bodyJson: string };

/** `doc list --recent [--year]`: the per-year recents; needs no Revit. */
function docRecentsArgs(year?: string | null): string[] {
  return docListArgv({ recent: true, year: readOptionalString(year) });
}

/** Open documents in the named SDK session. */
function docListArgs(session: SdkSessionSelection, doc?: string | null): string[] {
  return docListArgv({ ...session, doc: readOptionalString(doc) });
}

/** A per-session reading names its session; the SDK default ladder never picks one for a caller. */
function namedSession(request: SdkReading): SdkSessionSelection {
  if (!("session" in request) || !request.session)
    throw Error(
      `session-required: the ${request.read} reading names its Revit session; the host never picks one for you`,
    );
  return request.session;
}

const STATUS_TIMEOUT_MS = 60_000;

/**
 * Run one shelled session CLI invocation and shape the HTTP outcome: stdout (the CLI's JSON
 * envelope, emitted on success AND on failed verdicts) relays verbatim; a spawn failure is a 500;
 * a CLI that never answered is a 504 naming the real remedy. The 504 body is deliberately NOT
 * envelope-shaped: no envelope exists to relay, and inventing one would put a fake `state` and a
 * fake diagnostic code into a surface whose entire value is that its words are the SDK's.
 */
export function executeSessionCli<R>(
  args: readonly string[],
  runCli: SessionCliRunner<R>,
  timeoutMs: number,
  timeoutContext: { readonly action: string; readonly id?: string },
): Effect.Effect<SessionCliOutcome, never, R> {
  return Effect.gen(function* () {
    const outcome = yield* Effect.result(runCli(args).pipe(Effect.timeoutOption(timeoutMs)));
    if (outcome._tag === "Failure")
      return {
        status: 500,
        bodyJson: JSON.stringify({ ok: false, error: String(outcome.failure) }),
      } satisfies SessionCliOutcome;
    if (Option.isNone(outcome.success)) {
      const target = timeoutContext.id ? ` --id ${timeoutContext.id}` : "";
      return {
        status: 504,
        bodyJson: JSON.stringify({
          ok: false,
          error: `pe-revit session ${timeoutContext.action}${target} did not answer within ${Math.round(timeoutMs / 1000)}s. The process may still be alive but blocked inside a Revit API call, which only session reset ends.`,
          nextSteps: [
            timeoutContext.id
              ? `pe-revit session list --id ${timeoutContext.id} --json — read what the SDK actually observes`
              : `pe-revit session list --all --json — read what the SDK actually observes`,
            `pe-revit session reset --id ${timeoutContext.id ?? "<id>"} --unsaved keep|discard — recover a wedged session; choose what happens to unsaved work`,
          ],
        }),
      } satisfies SessionCliOutcome;
    }
    return { status: 200, bodyJson: outcome.success.value } satisfies SessionCliOutcome;
  });
}

// Real shell layer: the same launcher chain as hostUpdateRoute. An empty stdout means
// the resolved CLI does not speak this verb (e.g. a pre-session installed shim) — fail loudly
// instead of relaying a blank 200.
export const runPeRevitCli: SessionCliRunner = (args) =>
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

/** The read-only SDK verb a Reading names. Dialogs lists windows; dismissal is an Instances action. */
function sdkReadingArgs(request: SdkReading): string[] {
  switch (request.read) {
    case "holdings":
      throw Error("Holdings are read from canonical Machine.");
    case "sessions":
      return sessionStatusArgs(request.session, request.all);
    case "doctor":
      return doctorArgv({ deadline: new Date(Date.now() + 20_000).toISOString() });
    case "recents":
      return docRecentsArgs(request.year);
    case "documents":
      return docListArgs(namedSession(request));
    case "dialogs":
      return sessionDialogsArgv({ ...namedSession(request), all: request.all });
    case "logs":
      return sessionLogsArgv({ ...namedSession(request), tail: request.tail ?? 100 });
    case "ops":
      return opListArgv({ ...namedSession(request), tail: request.tail ?? 100 });
  }
}

/** One SDK observation owner; the browser's former fleet timer lives here. */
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
      if (request.read === "holdings") {
        return readHoldings(readMachine(), request);
      }
      if (hostRevitState.kind === "isolated") {
        if (request.read === "doctor")
          throw Error("Machine Revit diagnostics are unavailable in an isolated home.");
      }
      const args = sdkReadingArgs(request);
      // effect-edge: island, phase 5
      const result = await Effect.runPromise(
        executeSessionCli(args, runPeRevitCli, STATUS_TIMEOUT_MS, {
          action: request.read,
          id: request.session && "id" in request.session ? request.session.id : undefined,
        }).pipe(Effect.provide(NodeServices.layer)),
      );
      if (result.status !== 200) throw Error(result.bodyJson);
      return JSON.parse(result.bodyJson) as unknown;
    },
    (notify) => {
      const release = subscribe(notify);
      const timer = request.read === "sessions" ? setInterval(notify, 5_000) : undefined;
      return () => {
        release();
        if (timer) clearInterval(timer);
      };
    },
    accept,
  );
}

export const instancesReadingsRoute = (readMachine: () => Machine) =>
  HttpRouter.add(...requireHostMount("GET", "/instances/readings", "Reading").address, (req) =>
    Effect.tryPromise(async () => {
      const { sdkReadingSchema } = await import("@pe/agent-contracts");
      const query = new URL(req.url, "http://host").searchParams;
      if (
        [...query.keys()].some(
          (key) =>
            ![
              "read",
              "session",
              "year",
              "all",
              "tail",
              "key",
              "limit",
              "cursor",
              "section",
            ].includes(key),
        )
      )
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
