import { runSdkBoundary } from "./sdk-session.ts";
import { Effect } from "effect";
import type { DocumentActTarget } from "@pe/agent-contracts";
import { z } from "zod";
import { NodeServices } from "@effect/platform-node";
import { nativeProcessSchema, type ActionStep } from "@pe/agent-contracts";
import {
  opCancelArgv,
  opResultArgv,
  sessionListArgv,
  type Diagnostic,
  type OpReceiptResponseResult,
  type OpReceiptResult,
  type OpStateResult,
} from "@pe/host-contracts/pe-revit-contract";
import {
  combineVerifiedEvidence,
  mintVerifiedNativeEvidence,
  type VerifiedNativeEvidence,
} from "@pe/host-internal/native-evidence";
import { parsePeRevitEnvelope, peRevitLauncher } from "./pe-revit-launch.ts";
import { runPeRevitCli } from "./session-route.ts";
import { io, refused, StepFailure } from "@pe/host-internal/command-executor";
import { markDispatched, recordDecodedTerminal, validateDispatch } from "./action-dispatch.ts";
import type { ActionExecution, StepOptions } from "@pe/host-internal/action-execution";
import type { SdkReceiptReader } from "./native-receipts.ts";

/** SDK supervisor requests and Revit requests share one UUID, but have different refusal evidence. */
export const SDK_REQUEST_ID = "<request-id>";
export type SdkStepInput = {
  readonly expectSession?: string;
  readonly argv: readonly string[];
  readonly document?: DocumentActTarget;
};
export const readSdk = (
  args: readonly string[],
  limit: "2 minutes" | "15 minutes" | AbortSignal = "15 minutes",
) =>
  runSdkBoundary(
    runPeRevitCli(args).pipe(
      Effect.provide(NodeServices.layer),
      Effect.timeout(typeof limit === "string" ? limit : "15 minutes"),
    ),
    { signal: typeof limit === "string" ? undefined : limit },
  );

/** The single SDK CLI stdout decoder returning both the parsed envelope and exact wire bytes. */
export async function sdkWireEnvelope<T, R = unknown>(
  args: readonly string[],
  read: SdkReceiptReader = readSdk,
) {
  const wire = await read(args);
  const envelope = parsePeRevitEnvelope<T, R>(wire, args, peRevitLauncher());
  return { envelope, wire };
}

export const sdkEnvelope = async <T, R = unknown>(
  args: readonly string[],
  read: SdkReceiptReader = readSdk,
) => (await sdkWireEnvelope<T, R>(args, read)).envelope;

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

const namedSession = z.object({
  id: z.string(),
  receipt: z.object({ receiptPath: z.string().min(1) }),
});
const namedSessionResult = z.object({
  sessions: z
    .array(
      z.discriminatedUnion("case", [
        namedSession.extend({ case: z.literal("controlled-active"), process: nativeProcessSchema }),
        namedSession.extend({
          case: z.enum([
            "controlled-pending",
            "gone-receipt",
            "stopped-receipt",
            "unverifiable-receipt",
            "failed-receipt",
          ]),
        }),
      ]),
    )
    .max(1),
});
export type NamedSdkSessionRow = z.infer<typeof namedSessionResult>["sessions"][number];

/** Start recovery reads the exact session row and keeps the raw `session list` wire stdout. */
async function readNamedSdkSession(
  id: string,
  read: SdkReceiptReader,
): Promise<{ readonly session: NamedSdkSessionRow | null; readonly wire: string }> {
  const args = sessionListArgv({ id });
  const { envelope, wire } = await sdkWireEnvelope(args, read);
  if (
    envelope.exitCode === 3 &&
    envelope.diagnostics.length === 1 &&
    envelope.diagnostics[0]?.code === "session.no-match"
  )
    return { session: null, wire };
  const result = namedSessionResult.safeParse(envelope.result);
  const row = result.data?.sessions[0];
  if (envelope.exitCode !== 0 || envelope.diagnostics.length || !result.success || row?.id !== id)
    throw refused(`The SDK does not name one session '${id}'`);
  return { session: row, wire };
}

/** Start recovery has a sealed session name even when the launch has yet to identify a PID. */
export async function namedSdkSession(id: string, read: SdkReceiptReader) {
  return (await readNamedSdkSession(id, read)).session;
}

type SdkClassifiedReply =
  | { readonly kind: "ok"; readonly value: unknown; readonly wireEvidence: VerifiedNativeEvidence }
  | {
      readonly kind: "terminal-error";
      readonly outcome: "failed" | "cancelled";
      readonly status: number;
      readonly message: string;
      readonly payload: unknown;
      readonly wireEvidence: VerifiedNativeEvidence;
    }
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly message: string;
      readonly payload: unknown;
    }
  | {
      readonly kind: "unknown";
      readonly status: number;
      readonly message: string;
      readonly payload: unknown;
      readonly dispatched: boolean;
    };

/**
 * Unified SDK reply classifier for every verb (bootstrap, doc, session).
 * Mints `VerifiedNativeEvidence` strictly from raw CLI stdout when identity matches.
 */
function classifySdkReply(
  input: SdkStepInput,
  args: readonly string[],
  requestId: string,
  envelope: Awaited<ReturnType<typeof sdkEnvelope<unknown>>>,
  wire: string,
  keepEnvelope: boolean,
): SdkClassifiedReply {
  const result = envelope.result as {
    state?: string;
    requestId?: string | null;
    legs?: readonly unknown[];
    ok?: boolean;
    verb?: string;
  } | null;
  const state = result?.state;
  const expectsRequestId = input.argv.includes(SDK_REQUEST_ID);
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
  // K1c: no claim holds a live Revit's year, so a start that expected no session row and met one is
  // the SDK's refusal; its detail names the session. An adoption or a recorded-session expectation is not.
  const said =
    input.expectSession === "absent" &&
    envelope.diagnostics.some((d) => d.code === "op.stale-expectation")
      ? `Revit${args.includes("--year") ? ` ${args[args.indexOf("--year") + 1]}` : ""} already has a session, so nothing was started. Use that session or stop it first. (${sdkSaid})`
      : sdkSaid;

  if (isBootstrap) {
    if (!identityMatches) {
      return {
        kind: "unknown",
        status: 504,
        message: "Bootstrap SDK reply did not match the invoked verb",
        payload: envelope,
        dispatched: true,
      };
    }
    const wireEvidence = mintVerifiedNativeEvidence(requestId, "sdk", wire);
    if (envelope.exitCode !== 0 || !result?.ok || envelope.diagnostics.length) {
      return {
        kind: "terminal-error",
        outcome: "failed",
        status: 502,
        message: "Bootstrap operation failed; inspect the SDK envelope.",
        payload: envelope,
        wireEvidence,
      };
    }
    return { kind: "ok", value: envelope, wireEvidence };
  }

  if (envelope.diagnostics.some((d) => d.code === "doc.missing-links")) {
    if (!identityMatches) {
      return {
        kind: "unknown",
        status: 504,
        message: said,
        payload: envelope,
        dispatched: true,
      };
    }
    return {
      kind: "terminal-error",
      outcome: "failed",
      status: 409,
      message: said,
      payload: envelope,
      wireEvidence: mintVerifiedNativeEvidence(requestId, "sdk", wire),
    };
  }

  if (!state && (envelope.exitCode === 2 || envelope.exitCode === 3)) {
    return { kind: "refused", status: 409, message: said, payload: result };
  }

  const hasLegs = Boolean(result?.legs?.length);
  const preDispatchRefusal =
    (state === "refused" || state === "bad-invocation") &&
    !hasLegs &&
    (args[0] === "doc" || envelope.diagnostics.some((d) => NOT_DISPATCHED.has(d.code)));

  if (preDispatchRefusal) {
    // A mismatched non-null requestId belongs to another command, never a refusal of this one.
    if (expectsRequestId && reportedId !== null && reportedId !== requestId) {
      return {
        kind: "unknown",
        status: 504,
        message: said,
        payload: result,
        dispatched: false,
      };
    }
    return {
      kind: "refused",
      status: 409,
      message: said,
      payload: args[1] === "dialogs" ? envelope : result,
    };
  }

  const isTerminalState =
    state === "ok" ||
    state === "failed" ||
    state === "cancelled" ||
    (state === "refused" && hasLegs);

  if (!identityMatches) {
    return {
      kind: "unknown",
      status: 504,
      message: said,
      payload: result,
      dispatched: isTerminalState || hasLegs,
    };
  }

  if (state === "ok") {
    return {
      kind: "ok",
      value: keepEnvelope ? envelope : envelope.result,
      wireEvidence: mintVerifiedNativeEvidence(requestId, "sdk", wire),
    };
  }

  if (state === "failed") {
    return {
      kind: "terminal-error",
      outcome: "failed",
      status: 502,
      message: said,
      payload: result,
      wireEvidence: mintVerifiedNativeEvidence(requestId, "sdk", wire),
    };
  }

  if (state === "cancelled") {
    return {
      kind: "terminal-error",
      outcome: "cancelled",
      status: 499,
      message: said,
      payload: result,
      wireEvidence: mintVerifiedNativeEvidence(requestId, "sdk", wire),
    };
  }

  if (state === "refused" && hasLegs) {
    return {
      kind: "terminal-error",
      outcome: "failed",
      status: 409,
      message: said,
      payload: result,
      wireEvidence: mintVerifiedNativeEvidence(requestId, "sdk", wire),
    };
  }

  return {
    kind: "unknown",
    status: 504,
    message: said,
    payload: result,
    dispatched: hasLegs,
  };
}

/** Only parsed SDK outcomes attest dispatch. CLI entry alone proves no native effect. */
export async function dispatchSdk(
  input: SdkStepInput,
  requestId: string,
  read: SdkReceiptReader = readSdk,
  keepEnvelope = false,
  beforeSend?: () => Promise<void>,
) {
  const args = input.argv.map((arg) => (arg === SDK_REQUEST_ID ? requestId : arg));
  const invalid = await validateDispatch(requestId);
  if (invalid)
    throw new StepFailure(invalid.message, invalid.kind === "cancelled" ? 499 : 409, "refused");
  if (beforeSend) await beforeSend();
  const { envelope, wire } = await sdkWireEnvelope<unknown>(args, read);
  const classified = classifySdkReply(input, args, requestId, envelope, wire, keepEnvelope);
  switch (classified.kind) {
    case "ok":
      await markDispatched(requestId, "sdk");
      await recordDecodedTerminal(requestId, {
        transport: "sdk",
        wireEvidence: classified.wireEvidence,
      });
      return classified.value;
    case "terminal-error":
      await markDispatched(requestId, "sdk");
      await recordDecodedTerminal(requestId, {
        transport: "sdk",
        wireEvidence: classified.wireEvidence,
      });
      throw new StepFailure(
        classified.message,
        classified.status,
        classified.outcome,
        classified.payload,
      );
    case "refused":
      throw new StepFailure(classified.message, classified.status, "refused", classified.payload);
    case "unknown":
      if (classified.dispatched) await markDispatched(requestId, "sdk");
      throw new StepFailure(classified.message, classified.status, "unknown", classified.payload);
  }
}

export const runSdk = <A = unknown>(
  execution: ActionExecution,
  key: string,
  input: SdkStepInput,
  read: SdkReceiptReader = readSdk,
  options?: StepOptions<A>,
  keepEnvelope = false,
  beforeSend?: () => Promise<void>,
) =>
  execution.step(
    "native",
    key,
    input,
    (id) => io(() => dispatchSdk(input, id, read, keepEnvelope, beforeSend) as Promise<A>),
    options,
  );

type OpRead = OpReceiptResponseResult | OpReceiptResult | OpStateResult;
type SupervisorResponse = {
  verdict?: string;
  code?: string;
  resolved?: unknown;
  result?: { state?: string; legs?: readonly unknown[] } | null;
};

/**
 * Settle lost document and supervisor invocations from their durable SDK op receipts.
 * Reading a receipt never re-dispatches the original request.
 */
export async function recoverSdkStep(step: ActionStep, read: SdkReceiptReader = readSdk) {
  if (step.state === "succeeded" && step.result && typeof step.result === "object")
    return { step, evidence: { recordedNativeOutcome: true } };
  const argv = (step.input as SdkStepInput).argv;
  const supervisor = argv[0] === "session";
  const args = opResultArgv({ requestId: step.id });
  const { envelope: evidence, wire: opResultWire } = await sdkWireEnvelope<OpRead>(args, read);
  const result = evidence.result;
  if (result.requestId !== step.id) return { step, evidence };
  const intent = {
    id: step.id,
    key: step.key,
    kind: step.kind,
    input: step.input,
    transport: "sdk" as const,
  };
  const singleWireEvidence = () => mintVerifiedNativeEvidence(step.id, "sdk", opResultWire);
  const answered = "response" in result && result.response != null;
  const unknownRequest = evidence.diagnostics.some((d) => d.code === "op.unknown-request");
  // The process the SDK recorded running it is gone: it never completes (W2 20). A document op
  // ran in that Revit, so its lifetime ended with it; a start is done only if its session lives.
  if (
    result.state === "abandoned" &&
    evidence.diagnostics.some((d) => d.code === "op.process-dead")
  ) {
    const at = argv.indexOf("--id");
    const named = supervisor && argv[1] === "start" && at > 0 ? argv[at + 1]! : null;
    if (supervisor && !named) return { step, evidence };
    if (named) {
      const { session: row, wire: sessionListWire } = await readNamedSdkSession(named, read);
      if (row?.case === "controlled-pending") return { step, evidence };
      const wireEvidence = combineVerifiedEvidence(step.id, "sdk", opResultWire, sessionListWire);
      if (row?.case === "controlled-active")
        return {
          step: {
            ...intent,
            state: "succeeded" as const,
            result: { state: "ok", id: named, session: row },
          },
          evidence,
          wireEvidence,
        };
      return {
        step: {
          ...intent,
          state: "failed" as const,
          error: `The pe-revit running it is gone and session '${named}' is ${row?.case ?? "not registered"}`,
          status: 410,
          // A dead supervisor plus an absent/ended named session proves this created
          // lifetime cannot finish. A new request may replace it, never replay it.
          retired: true as const,
        },
        evidence,
        wireEvidence,
      };
    }
    return {
      step: {
        ...intent,
        state: "failed" as const,
        error: "The Revit running it is gone; what it did in that Revit ended with it",
        status: 410,
      },
      evidence,
      wireEvidence: singleWireEvidence(),
    };
  }
  let response: unknown = answered ? result.response : undefined;
  let notDispatched = !supervisor || unknownRequest;
  if (supervisor && !unknownRequest) {
    const receipt =
      "receipt" in result
        ? (result.receipt as { requestId?: string; key?: string; verdict?: string } | null)
        : null;
    if (
      !answered ||
      receipt?.requestId !== step.id ||
      receipt.key !== `session.${argv[1]}` ||
      receipt.verdict !== result.state
    )
      return { step, evidence };
    // The supervisor's op response (recorded, beta.208): the verb's result and resolution, not
    // its CLI envelope; a refusal names its one code.
    const answer = response as SupervisorResponse;
    if (answer.verdict !== result.state || (answer.result && answer.result.state !== result.state))
      return { step, evidence };
    notDispatched = !answer.result?.legs?.length && NOT_DISPATCHED.has(answer.code ?? "");
    // Adoption needs resolved process evidence on resume; other supervisors return their payload.
    response = step.key.endsWith(".adopt")
      ? { result: answer.result, resolved: answer.resolved }
      : answer.result;
  }
  if (result.state === "ok" && answered)
    return {
      step: { ...intent, state: "succeeded" as const, result: response ?? null },
      evidence,
      wireEvidence: singleWireEvidence(),
    };
  // A document refusal never ran; a supervisor refusal can follow completed effect legs.
  if (result.state === "refused" && (answered || unknownRequest))
    return {
      step: {
        ...intent,
        state: "failed" as const,
        error: unknownRequest
          ? "The SDK never admitted this action; nothing was dispatched"
          : `The SDK refused this admitted action${"error" in step && step.error ? `: ${step.error}` : ""}`,
        status: 409,
        ...(notDispatched ? { notDispatched: true as const } : {}),
      },
      evidence,
      wireEvidence: singleWireEvidence(),
    };
  if (result.state === "failed" && answered)
    return {
      step: {
        ...intent,
        state: "failed" as const,
        error: "The SDK recorded this action failed",
        status: 502,
      },
      evidence,
      wireEvidence: singleWireEvidence(),
    };
  if (result.state === "cancelled" && answered)
    return {
      step: {
        ...intent,
        state: "cancelled" as const,
        error: "The SDK cancelled this action",
        status: 499,
      },
      evidence,
      wireEvidence: singleWireEvidence(),
    };
  // running, timed-out, abandoned: the work may still land; it stays unknown.
  return { step, evidence };
}

/**
 * Cancel a running Instances action through the SDK: its native step id IS the SDK request id.
 * A supervisor op refuses (`op.supervisor-not-cancellable`) and the refusal is the answer.
 */
export async function cancelSdkStep(requestId: string, read: SdkReceiptReader = readSdk) {
  const args = opCancelArgv({ requestId });
  const envelope = await sdkEnvelope(args, read);
  if (envelope.diagnostics.length)
    throw Error(envelope.diagnostics.map((d: Diagnostic) => `${d.code}: ${d.detail}`).join("; "));
}
