import { z } from "zod";
import { Effect } from "effect";
import {
  nativeProcessSchema,
  nativeReceiptSchema as receiptSchema,
  nativeReceiptResponseSchema,
  type NativeProcess,
  type ReceiptFact,
} from "@pe/agent-contracts";
import {
  BridgeWireCodes,
  BridgeWireVerdictsTerminal,
  OP_RESULT_STATES,
  opResultArgv,
  sessionListArgv,
  type OpReceiptResponseResult,
  type OpReceiptResult,
  type OpStateResult,
} from "@pe/host-contracts/pe-revit-contract";
import type { ActionStep } from "@pe/agent-contracts";
import type { VerifiedNativeEvidence } from "@pe/host-internal/native-evidence";
import { combineTransportEvidence, mintTransportEvidence } from "./native-evidence-seal.ts";
import { readSdk, runSdkBoundary } from "./sdk-session.ts";
import { sdkWireEnvelope } from "./sdk-dispatch.ts";
import { SdkBridgeDiscovery } from "./sdk-bridge-discovery.ts";
import {
  decodeSdkTerminal,
  isUnresolvedSdkFrame,
  matchingSdkFrame,
  sdkBridgeOp,
  sdkFailureStatus,
  sdkNotDispatched,
  sdkOpFrame,
  sdkOpPath,
} from "./sdk-bridge-transport.ts";

export type { NativeProcess } from "@pe/agent-contracts";
export type SdkReceiptReader = (args: readonly string[], signal?: AbortSignal) => Promise<string>;

const sdkVerdictSchema = z.enum(OP_RESULT_STATES);
const terminalVerdictSchema = z.enum(BridgeWireVerdictsTerminal);
const nativeObservation = z.object({
  requestId: z.string(),
  observation: z.discriminatedUnion("read", [
    z.object({ read: z.literal("unverifiable"), problem: z.string() }),
    z.object({
      read: z.literal("observed"),
      requestId: z.string(),
      key: z.string(),
      door: z.string().nullable(),
      originalProcess: z.object({ pid: z.int().positive(), processStartUtc: z.string() }),
      terminal: z.enum(["pending", "recorded"]),
      response: z.object({ state: z.string(), value: z.unknown() }),
    }),
  ]),
});

/** An original attempt from the SDK's durable authority can answer a lost Host process. */
async function recoverBridgeObservation(
  step: ActionStep,
  original: NativeProcess,
  raw: unknown,
  opResultWire: string,
) {
  const decoded = nativeObservation.safeParse(raw);
  if (!decoded.success) return null;
  const { requestId, observation: saved } = decoded.data;
  const localRef = { requestId: step.id, key: step.key, process: original };
  const observation: Extract<ReceiptFact, { kind: "native" }> = {
    kind: "native",
    verdict: "unknown",
    localRef,
  };
  const unresolved = (problem: string) => ({ step, evidence: { requestId, problem }, observation });
  if (saved.read === "unverifiable") return unresolved(saved.problem);
  if (
    requestId !== step.id ||
    saved.requestId !== step.id ||
    saved.key !== step.key ||
    saved.originalProcess.pid !== original.pid ||
    saved.originalProcess.processStartUtc !== original.processStartUtc
  )
    return unresolved("The SDK observation belongs to another operation or Revit process");
  if (saved.door !== "pe-revit/op-run")
    return unresolved(
      "This attempt used the previous WebSocket bridge. The SDK door cannot replay it",
    );
  if (saved.terminal !== "recorded") return unresolved("The SDK still owes a terminal receipt");
  const response = sdkOpFrame.safeParse(saved.response.value).data;
  let frame = response && matchingSdkFrame(response, step.id, step.key);
  let liveWire: Uint8Array | undefined;
  // beta.239 op result reads the immutable original attempt. Its live GET attaches the eventual
  // receipt. Re-resolve only the exact original process, with the SDK's full-precision start time.
  if (
    frame &&
    isUnresolvedSdkFrame(frame) &&
    (frame.verdict === "abandoned" || frame.verdict === "timed-out")
  ) {
    const live = await runSdkBoundary(
      Effect.gen(function* () {
        const discover = yield* SdkBridgeDiscovery;
        const { sessions } = yield* discover;
        const endpoint = sessions.find(
          (session) =>
            session.processId === original.pid &&
            session.processStartUtc === original.processStartUtc,
        );
        if (!endpoint) return undefined;
        return yield* sdkBridgeOp(endpoint, sdkOpPath(step.id));
      }).pipe(Effect.orElseSucceed(() => undefined)),
    );
    if (live && live.frame.verdict === frame.verdict && live.frame.code === frame.code) {
      const matched = matchingSdkFrame(live.frame, step.id, step.key);
      if (matched) {
        frame = matched;
        liveWire = live.raw;
      }
    }
  }
  if (!frame) return unresolved("The SDK has no matching terminal response");
  const terminal = decodeSdkTerminal(frame);
  if (!terminal) return unresolved("The SDK receipt has invalid touched or evidence data");
  const evidence = {
    requestId,
    door: saved.door,
    verdict: frame.verdict,
    code: frame.code,
    ...("settledUtc" in frame ? { settledUtc: frame.settledUtc } : {}),
  };
  const fact = {
    ...observation,
    verdict: sdkVerdictSchema.safeParse(frame.verdict).data ?? "unknown",
  } as const;
  const { id, key, kind, input, process, dispatchedAt } = step;
  const intent = {
    id,
    key,
    kind,
    input,
    process,
    dispatchedAt,
    transport: "bridge" as const,
    ...terminal,
  };
  if (isUnresolvedSdkFrame(frame))
    return {
      step: terminal.bridgeReply === "touched" ? { ...step, ...terminal } : step,
      evidence,
      observation: fact,
    };
  const wireEvidence =
    liveWire !== undefined
      ? combineTransportEvidence(step.id, "bridge", opResultWire, liveWire)
      : mintTransportEvidence(step.id, "bridge", opResultWire);
  if (frame.verdict === "ok")
    return {
      step: { ...intent, state: "succeeded" as const, result: frame.result ?? null },
      evidence,
      wireEvidence,
      observation: fact,
    };
  const error = frame.detail ?? `Revit answered ${frame.verdict}`;
  if (frame.verdict === "cancelled")
    return {
      step: {
        ...intent,
        state: "cancelled" as const,
        error,
        status: 499,
        ...(sdkNotDispatched(frame) ? { notDispatched: true as const } : {}),
      },
      evidence,
      wireEvidence,
      observation: fact,
    };
  return {
    step: {
      ...intent,
      state: "failed" as const,
      error,
      status: sdkFailureStatus(frame),
      ...(frame.code ? { nativeOutcome: frame.code } : {}),
      ...(sdkNotDispatched(frame) ? { notDispatched: true as const } : {}),
    },
    evidence,
    wireEvidence,
    observation: fact,
  };
}

// Process identity is independent of the SDK's document and fence projections.
const originalProcessResult = z.object({
  sessions: z.tuple([
    z.object({
      case: z.enum(["controlled-active", "observed-active"]),
      process: nativeProcessSchema,
    }),
  ]),
});

/** Exact bridge process pair only; a mutable SDK session name is never a recovery selector. */
export async function readOriginalProcess(
  pid: number,
  start: number | string,
  read: SdkReceiptReader = readSdk,
): Promise<NativeProcess> {
  const { envelope } = await sdkWireEnvelope<unknown>(sessionListArgv({ pid }), read);
  if (envelope.diagnostics.length) throw Error("SDK process identity read reported diagnostics");
  const result = originalProcessResult.safeParse(envelope.result);
  const process = result.data?.sessions[0].process;
  if (
    envelope.exitCode !== 0 ||
    !process ||
    process.pid !== pid ||
    (typeof start === "string"
      ? process.processStartUtc !== start
      : Date.parse(process.processStartUtc) !== start)
  )
    throw Error("Cannot prove the original bridge process incarnation before dispatch");
  return process;
}
/** The SDK owns exact receipt selection and path resolution. No latest-lookup fallback. */
export const nativeReceiptArgs = (
  requestId: string,
  original: NativeProcess,
  key: string,
): string[] => {
  return opResultArgv({
    requestId,
    pid: original.pid,
    processStartUtc: original.processStartUtc,
    key,
  });
};
/** A bridge registration that now serves the original's SDK session from another process. */
export type Successor = {
  readonly sdkSessionId: string;
  readonly pid: number;
  readonly processStartUtcUnixMs: number | null;
};
export async function readNativeReceipt(
  step: ActionStep,
  original: NativeProcess,
  read: SdkReceiptReader = readSdk,
  successor?: Successor,
): Promise<{
  step: ActionStep;
  evidence: unknown;
  wireEvidence?: VerifiedNativeEvidence;
  observation: Extract<ReceiptFact, { kind: "native" }>;
}> {
  const args = nativeReceiptArgs(step.id, original, step.key);
  const { envelope: evidence, wire: opResultWire } = await sdkWireEnvelope<
    OpReceiptResponseResult | OpReceiptResult | OpStateResult
  >(args, read);
  const result = evidence.result;
  const originalAttempt = await recoverBridgeObservation(step, original, result, opResultWire);
  if (originalAttempt) return originalAttempt;
  const receipt = receiptSchema.safeParse("receipt" in result ? result.receipt : undefined);
  const matches =
    result.requestId === step.id &&
    (receipt.success
      ? receipt.data.requestId === step.id &&
        receipt.data.key === step.key &&
        receipt.data.pid === original.pid &&
        receipt.data.processStartUtc === original.processStartUtc &&
        receipt.data.verdict === result.state &&
        evidence.diagnostics.length === 0
      : !terminalVerdictSchema.safeParse(result.state).success);
  const verdict = matches ? sdkVerdictSchema.safeParse(result.state).data : undefined;
  const observation: Extract<ReceiptFact, { kind: "native" }> = {
    kind: "native",
    verdict: verdict ?? "unknown",
    localRef: { requestId: step.id, key: step.key, process: original },
  };
  const unchanged = () => ({ step, evidence, observation });
  const wireTransport = step.transport === "sdk" ? "sdk" : "bridge";
  const singleWireEvidence = () => mintTransportEvidence(step.id, wireTransport, opResultWire);
  const intent = {
    id: step.id,
    key: step.key,
    kind: step.kind,
    input: step.input,
    ...(step.transport === "bridge"
      ? {
          transport: step.transport,
          ...(step.touched ? { touched: step.touched } : {}),
          ...(step.nativeEvidence ? { nativeEvidence: step.nativeEvidence } : {}),
          ...(step.bridgeReply ? { bridgeReply: step.bridgeReply } : {}),
        }
      : "opReceipt" in step
        ? {
            transport: step.transport,
            opReceipt: step.opReceipt,
            touched: step.touched,
            ...(step.nativeEvidence ? { nativeEvidence: step.nativeEvidence } : {}),
          }
        : { transport: step.transport }),
    ...(step.process ? { process: step.process } : {}),
    ...(step.dispatchedAt ? { dispatchedAt: step.dispatchedAt } : {}),
  };
  const codes = evidence.diagnostics.map((diagnostic) => diagnostic.code);
  const replaced =
    successor !== undefined &&
    (successor.pid !== original.pid ||
      successor.processStartUtcUnixMs !== Date.parse(original.processStartUtc));
  // The original process can never answer: the SDK saw it die, or it cannot read the pid
  // (Win32 error 31 after a crash) while the same SDK session re-registered as another process.
  const gone =
    result.requestId === step.id &&
    ((result.state === "abandoned" &&
      codes.includes("op.process-dead") &&
      !codes.includes("op.superseded-terminal")) ||
      (result.state === "running" && codes.includes("op.liveness-unknown") && replaced));
  if (gone)
    return {
      step: {
        ...intent,
        state: "failed",
        error: `Revit process ${original.pid} ended before '${step.key}' recorded an outcome`,
        status: 503,
        ...(step.transport === "bridge" && step.dispatchedAt && step.bridgeReply !== "touched"
          ? { touched: { kind: "unknown" as const, reason: "process-exit" as const } }
          : {}),
        evidence: {
          result: {
            process: original,
            sdk: { state: result.state, diagnostics: evidence.diagnostics },
            ...(replaced ? { successor } : {}),
          },
        },
      },
      evidence: { sdk: evidence, ...(replaced ? { successor } : {}) },
      wireEvidence: singleWireEvidence(),
      observation,
    };
  // Settled only when the answer is the receipt's own terminal verdict with its response: not
  // `running`, not a dead incarnation's bare receipt, not a superseded or late answer.
  if (!("response" in result) || !receipt.success || !matches) return unchanged();
  const decoded = nativeReceiptResponseSchema.safeParse(result.response);
  if (!decoded.success) return unchanged();
  const response = decoded.data;
  // The C# op receipt supplies evidence, never a replacement for the host's dispatch fact.
  const terminal =
    intent.transport === "bridge"
      ? { ...intent, bridgeReply: "touched" as const, touched: response.touched }
      : { ...intent, opReceipt: receipt.data, touched: response.touched };
  if (receipt.data.verdict === "ok" && "payload" in response)
    return {
      step: {
        ...terminal,
        state: "succeeded",
        result: response.payload,
        ...(response.evidence ? { nativeEvidence: response.evidence } : {}),
      },
      evidence,
      wireEvidence: singleWireEvidence(),
      observation,
    };
  if (!("error" in response)) return unchanged();
  const { error, statusCode: status, outcome: nativeOutcome } = response;
  if (receipt.data.verdict === "cancelled" && status === 499)
    return {
      step: {
        ...terminal,
        state: "cancelled",
        error,
        status,
        ...(nativeOutcome === BridgeWireCodes.CancelledBeforeDispatch
          ? { nativeOutcome, notDispatched: true }
          : {}),
      },
      evidence,
      wireEvidence: singleWireEvidence(),
      observation,
    };
  // The typed outcome establishes whether the operation was dispatched.
  if (
    nativeOutcome &&
    new Set<string>([
      BridgeWireCodes.CancelledBeforeDispatch,
      BridgeWireCodes.TimedOutBeforeDispatch,
      BridgeWireCodes.QueueUnresponsive,
      BridgeWireCodes.QueueDisposed,
    ]).has(nativeOutcome)
  )
    return {
      step: { ...terminal, state: "failed", error, status, nativeOutcome, notDispatched: true },
      evidence,
      wireEvidence: singleWireEvidence(),
      observation,
    };
  if (receipt.data.verdict === "failed")
    return {
      step: {
        ...terminal,
        state: "failed",
        error,
        status,
        ...(nativeOutcome ? { nativeOutcome } : {}),
      },
      evidence,
      wireEvidence: singleWireEvidence(),
      observation,
    };
  return unchanged();
}
