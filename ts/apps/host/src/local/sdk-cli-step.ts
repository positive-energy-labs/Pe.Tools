import { dirname, isAbsolute, join, relative } from "node:path";
import { NodeServices } from "@effect/platform-node";
import type { AttemptOutcome } from "@pe/host-core";
import { productIdentity } from "@pe/host-contracts/contracts";
import {
  parsePeRevitEnvelope,
  peRevitLaunch,
  validatePeRevitEnvelope,
  type PeRevitLaunch,
} from "@pe/host-contracts/node/pe-revit-cli";
import {
  decodeVerbEnvelope,
  GENERATED_FROM,
  opCancelArgv,
  type Diagnostic,
  type OpReceiptResponseResult,
  type OpReceiptResult,
  type OpStateResult,
} from "@pe/host-contracts/pe-revit-contract";
import { runHostChild } from "@pe/host-internal/host-child";
import { Effect } from "effect";
import type { DesktopHostConfigValue } from "../desktop-config.ts";
import { homeSdkRequest } from "../revit-home.ts";

/** Config slice needed to launch `pe-revit` without reading module globals. */
export type SdkCliLaunchConfig = Pick<DesktopHostConfigValue, "lane" | "sourceRoot" | "revitState">;

/** SDK supervisor requests and Revit requests share one UUID, but have different refusal evidence. */
export const SDK_REQUEST_ID = "<request-id>";

interface SdkEnvelopeShape<T = unknown> {
  readonly exitCode: number;
  readonly diagnostics: ReadonlyArray<{ readonly code: string; readonly detail: string }>;
  readonly result: T;
}

export type SdkOpRead = OpReceiptResponseResult | OpReceiptResult | OpStateResult;

const NOT_DISPATCHED = new Set([
  "op.stale-expectation",
  "op.intent-conflict",
  "op.admission-unavailable",
  "op.request-id-unusable",
  "session.dialog-identity-required",
  "session.dialog-identity-stale",
  "session.dialog-receiver-unavailable",
  "session.bad-invocation",
  "session.year-mismatch",
  "session.no-sessions-for-year",
]);

type SupervisorResponse = {
  verdict?: string;
  code?: string | null;
  resolved?: unknown;
  result?: { state?: string; legs?: readonly unknown[] } | null;
};

function withStderr(error: unknown, stderr: string): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  const tail = stderr.trim();
  return tail ? new Error(`${failure.message}; stderr: ${tail}`) : failure;
}

/** Build the `pe-revit` CLI invocation from explicit desktop config (zero module globals). */
export function peRevitLaunchForConfig(
  config: SdkCliLaunchConfig,
): PeRevitLaunch & { readonly env?: NodeJS.ProcessEnv } {
  const launch = peRevitLaunch({
    lane: config.lane,
    devWorkingDirectory: config.sourceRoot,
    vendorName: productIdentity.vendorName,
    productName: productIdentity.productName,
  });
  return config.revitState.kind === "isolated"
    ? { ...launch, env: { ...process.env, ...config.revitState.sdkEnv } }
    : launch;
}

/** Run `pe-revit` CLI and return validated raw JSON stdout text as an Effect. */
export const runPeRevitCliWithConfig = Effect.fn("DesktopSdkCli.runRaw")(function* (
  config: SdkCliLaunchConfig,
  args: readonly string[],
) {
  const launch = peRevitLaunchForConfig(config);
  const request = yield* Effect.tryPromise({
    try: async () => {
      if (config.revitState.kind === "machine") return { kind: "sdk" as const, args };
      if (args[0] === "bootstrap") {
        throw Error(
          "Align Revit add-ins from the machine host. This home's census is scoped to its own sessions.",
        );
      }
      return homeSdkRequest(config.revitState.recentsFile, args);
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
  if (request.kind === "local") {
    return JSON.stringify({ result: { recents: request.value.result.recents } });
  }
  const { stdout, stderr } = yield* runHostChild(launch.cmd, [...launch.args, ...request.args], {
    cwd: launch.cwd,
    env: launch.env,
  }).pipe(Effect.provide(NodeServices.layer));
  return yield* Effect.try({
    try: () => validatePeRevitEnvelope(stdout, request.args, launch),
    catch: (error) => withStderr(error, stderr),
  });
});

/** Spawn `pe-revit` and return its parsed envelope as an Effect (config-parameterized, zero globals). */
export const sdkEnvelope = <T, R = unknown>(
  config: SdkCliLaunchConfig,
  args: readonly string[],
  limit: "2 minutes" | "15 minutes" = "15 minutes",
): Effect.Effect<ReturnType<typeof parsePeRevitEnvelope<T, R>>, Error> =>
  Effect.gen(function* () {
    const launch = peRevitLaunchForConfig(config);
    const request = yield* Effect.tryPromise({
      try: async () => {
        if (config.revitState.kind === "machine") return { kind: "sdk" as const, args };
        if (args[0] === "bootstrap") {
          throw Error(
            "Align Revit add-ins from the machine host. This home's census is scoped to its own sessions.",
          );
        }
        return homeSdkRequest(config.revitState.recentsFile, args);
      },
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });
    if (request.kind === "local") {
      return yield* Effect.fail(
        new Error("Local isolated-home reads cannot produce native SDK wire evidence"),
      );
    }
    const { stdout, stderr } = yield* runHostChild(launch.cmd, [...launch.args, ...request.args], {
      cwd: launch.cwd,
      env: launch.env,
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.timeout(limit),
      Effect.mapError((error) => (error instanceof Error ? error : new Error(String(error)))),
    );
    return yield* Effect.try({
      try: () => parsePeRevitEnvelope<T, R>(stdout, request.args, launch),
      catch: (error) => withStderr(error, stderr),
    });
  });

/** A failed doctor check is usable for binding only when the SDK recommends installing.
 * beta.248 reports read errors and missing source with the same exit code but a verify fix. */
export function bootstrapEvidence(args: readonly string[], value: unknown) {
  const [, verb] = args;
  const year = args[args.indexOf("--year") + 1];
  const root = args.includes("--root") ? args[args.indexOf("--root") + 1] : undefined;
  if (
    args[0] !== "bootstrap" ||
    !/^20\d{2}$/.test(year) ||
    args.indexOf("--year") !== args.lastIndexOf("--year") ||
    args.indexOf("--root") !== args.lastIndexOf("--root") ||
    (args.includes("--root") && (!root || !isAbsolute(root))) ||
    (verb !== "verify" && verb !== "install")
  )
    return null;

  let envelope;
  try {
    envelope = decodeVerbEnvelope(`bootstrap ${verb}`, value);
  } catch {
    return null;
  }
  const { binary, result, diagnostics, exitCode, effect } = envelope;
  if ("state" in result) return { kind: "rejected" as const, state: result.state };
  if (diagnostics.length || binary.informationalVersion?.split("+")[0] !== GENERATED_FROM)
    return null;

  const base = "checks" in result ? result.repoRoot : result.addinsBase;
  if (!isAbsolute(base) || (root !== undefined && relative(join(root, "addins"), base)))
    return null;
  const directory = join(base, year);
  const years = "checks" in result ? result.revitYears : result.years;
  if (years.length !== 1 || years[0] !== Number(year)) return null;

  if ("checks" in result) {
    const [check] = result.checks;
    if (
      verb !== "verify" ||
      effect ||
      result.partial.length ||
      result.checks.length !== 1 ||
      check.id !== "bootstrap" ||
      check.year !== Number(year) ||
      check.advisory
    )
      return null;
    if (exitCode === 0 && check.ok) return { kind: "ok" as const, directory, binary };
    if (exitCode === 3 && !check.ok && check.fix?.startsWith("pe-revit bootstrap install "))
      return { kind: "repairable" as const, directory, binary };
    return null;
  }

  const [action] = result.actions;
  const noChange = effect?.state === "not-sent" && action?.status === "already-current";
  if (
    result.verb !== verb ||
    exitCode !== 0 ||
    !result.ok ||
    effect?.name !== `bootstrap.${verb}` ||
    (effect.state !== "effect-observed" && !noChange) ||
    result.actions.length !== 1 ||
    action.year !== Number(year) ||
    !isAbsolute(action.dest) ||
    relative(directory, dirname(action.dest)) ||
    action.op !== "copy" ||
    !["installed", "already-current"].includes(action.status)
  )
    return null;
  return { kind: "ok" as const, directory, binary };
}

/**
 * Pure SDK reply classifier for every verb (bootstrap, doc, session).
 * Single canonical owner shared across desktop CLI step dispatch and conformance tests.
 */
export function classifyRevitCliReply(
  rawArgv: readonly string[],
  args: readonly string[],
  requestId: string,
  envelope: SdkEnvelopeShape,
  options?: { readonly expectSession?: string; readonly keepEnvelope?: boolean },
): AttemptOutcome {
  const result = (
    envelope.result && typeof envelope.result === "object" ? envelope.result : null
  ) as {
    state?: string;
    requestId?: string | null;
    legs?: readonly unknown[];
    verb?: string;
  } | null;
  const state = result?.state;
  const expectsRequestId = rawArgv.includes(SDK_REQUEST_ID);
  const reportedId =
    typeof result?.requestId === "string" && result.requestId.length > 0 ? result.requestId : null;
  const isBootstrap = args[0] === "bootstrap";
  const isSessionList = args[0] === "session" && args[1] === "list";

  const identityMatches = expectsRequestId
    ? reportedId === requestId
    : (isBootstrap || isSessionList) &&
      (reportedId === null || reportedId === requestId) &&
      (!isBootstrap || !result?.verb || result.verb === args[1]);

  const sdkSaid =
    envelope.diagnostics.map((d) => `${d.code}: ${d.detail}`).join("; ") ||
    `pe-revit ${state ?? "answered no state"}`;
  const said =
    options?.expectSession === "absent" &&
    envelope.diagnostics.some((d) => d.code === "op.stale-expectation")
      ? `Revit${args.includes("--year") ? ` ${args[args.indexOf("--year") + 1]}` : ""} already has a session, so nothing was started. Use that session or stop it first. (${sdkSaid})`
      : sdkSaid;

  if (isBootstrap) {
    if (!identityMatches)
      return {
        kind: "unknown",
        message: "Bootstrap SDK reply did not match the invoked verb",
        dispatched: true,
      };
    const evidence = bootstrapEvidence(args, envelope);
    if (evidence?.kind === "rejected" && ["refused", "bad-invocation"].includes(evidence.state))
      return { kind: "refused", message: said };
    if (evidence?.kind !== "ok")
      return {
        kind: "failed",
        status: 502,
        message: "Bootstrap operation failed; inspect the SDK envelope.",
        payload: envelope,
      };
    return { kind: "succeeded", result: envelope };
  }

  // An unresponsive queue admitted nothing. An abandoned op may still finish.
  if (envelope.diagnostics.some((d) => d.code === "op.queue-unresponsive"))
    return { kind: "unknown", dispatched: false, message: said };
  if (envelope.diagnostics.some((d) => d.code === "doc.missing-links"))
    return identityMatches
      ? { kind: "failed", status: 409, message: said, payload: envelope }
      : { kind: "unknown", dispatched: true, message: said };

  const hasLegs = Boolean(result?.legs?.length);
  const preDispatchRefusal =
    (!state && (envelope.exitCode === 2 || envelope.exitCode === 3)) ||
    ((state === "refused" || state === "bad-invocation") &&
      !hasLegs &&
      (args[0] === "doc" || envelope.diagnostics.some((d) => NOT_DISPATCHED.has(d.code))));
  if (preDispatchRefusal)
    return expectsRequestId && reportedId !== null && reportedId !== requestId
      ? { kind: "unknown", dispatched: false, message: said }
      : { kind: "refused", message: said };

  if (!identityMatches)
    return {
      kind: "unknown",
      message: said,
      dispatched: hasLegs || state === "ok" || state === "failed" || state === "cancelled",
    };
  if (state === "ok")
    return { kind: "succeeded", result: options?.keepEnvelope ? envelope : envelope.result };
  if (state === "cancelled") return { kind: "cancelled" };
  if (state === "failed" || (state === "refused" && hasLegs))
    return {
      kind: "failed",
      status: state === "failed" ? 502 : 409,
      message: said,
      payload: result,
    };
  return { kind: "unknown", dispatched: hasLegs, message: said };
}

/**
 * Pure classifier for `pe-revit op result` recovery envelopes.
 * Enforces terminal `failed`/`refused` invariants: requires `response != null`
 * (or `op.unknown-request` for pre-dispatch refusal, or `abandoned` + `op.process-dead` for doc ops).
 */
export function classifyRevitCliOpState(
  requestId: string,
  envelope: SdkEnvelopeShape<SdkOpRead>,
): AttemptOutcome {
  const result = envelope.result;
  if (!result || result.requestId !== requestId) {
    return {
      kind: "unknown",
      dispatched: true,
      message: "SDK opState reply did not match the requested id.",
    };
  }
  const unknownRequest = envelope.diagnostics.some((d) => d.code === "op.unknown-request");
  const processDead = envelope.diagnostics.some((d) => d.code === "op.process-dead");
  const answered = "response" in result && result.response != null;
  const receipt =
    "receipt" in result && result.receipt && typeof result.receipt === "object"
      ? (result.receipt as {
          readonly requestId?: string;
          readonly key?: string;
          readonly verdict?: string;
        })
      : null;
  const isSupervisor = typeof receipt?.key === "string" && receipt.key.startsWith("session.");

  if (result.state === "abandoned" && processDead) {
    if (isSupervisor) {
      return {
        kind: "unknown",
        dispatched: true,
        message:
          "The pe-revit supervisor exited; session liveness must be checked before settling.",
      };
    }
    return {
      kind: "failed",
      status: 410,
      message: "The Revit running it is gone; what it did in that Revit ended with it.",
    };
  }

  // Abandoned with its Revit alive: the op is still running on the API thread (`AbandonedStillRunning`).
  if (result.state === "abandoned" && !isSupervisor)
    return {
      kind: "unknown",
      dispatched: true,
      message: "The op was abandoned while still running; its Revit cannot take another.",
    };

  if (isSupervisor && !unknownRequest) {
    if (!answered || receipt?.requestId !== requestId || receipt.verdict !== result.state) {
      return {
        kind: "unknown",
        dispatched: true,
        message: "SDK supervisor receipt did not attest a matching settled outcome.",
      };
    }
    const answer = result.response as SupervisorResponse;
    if (
      answer.verdict !== result.state ||
      (answer.result && answer.result.state !== result.state)
    ) {
      return {
        kind: "unknown",
        dispatched: true,
        message: "SDK supervisor response disagreed with receipt state.",
      };
    }
  }

  if (result.state === "ok" && answered) {
    return { kind: "succeeded", result: result.response };
  }
  if (result.state === "cancelled" && answered) {
    return { kind: "cancelled" };
  }
  if (result.state === "refused" && unknownRequest) {
    return {
      kind: "refused",
      message: "The SDK never admitted this action; nothing was dispatched.",
    };
  }
  if (result.state === "refused" && answered) {
    if (isSupervisor) {
      const answer = result.response as SupervisorResponse;
      if (!answer.result?.legs?.length && NOT_DISPATCHED.has(answer.code ?? "")) {
        return {
          kind: "refused",
          message: "The SDK refused this supervisor action before dispatch.",
        };
      }
    }
    return {
      kind: "failed",
      status: 409,
      message: "The SDK refused this admitted action.",
      payload: result.response,
    };
  }
  if (result.state === "failed" && answered) {
    return {
      kind: "failed",
      status: 502,
      message: "The SDK recorded this action failed.",
      payload: result.response,
    };
  }
  return {
    kind: "unknown",
    dispatched: true,
    message: `The SDK reports state '${result.state}'.`,
  };
}

/** Cancel a running SDK CLI step by requestId. */
export const cancelSdkStep = Effect.fn("DesktopSdkCli.cancel")(function* (
  config: SdkCliLaunchConfig,
  requestId: string,
) {
  const envelope = yield* sdkEnvelope(config, opCancelArgv({ requestId }));
  if (envelope.diagnostics.length) {
    return yield* Effect.fail(
      new Error(envelope.diagnostics.map((d: Diagnostic) => `${d.code}: ${d.detail}`).join("; ")),
    );
  }
});
