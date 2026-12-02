import { z } from "zod";
import {
  nativeProcessSchema,
  nativeReceiptSchema as receiptSchema,
  nativeReceiptResponseSchema,
  type NativeProcess,
  type ReceiptFact,
} from "@pe/agent-contracts";
import {
  BridgeWireVerdictsTerminal,
  OP_RESULT_STATES,
  opResultArgv,
  sessionListArgv,
  type OpReceiptResponseResult,
  type OpReceiptResult,
  type OpStateResult,
} from "@pe/host-contracts/pe-revit-contract";
import type { ActionStep } from "@pe/agent-contracts";
import { readSdk } from "./sdk-session.ts";
import { parsePeRevitEnvelope, peRevitLauncher } from "./pe-revit-launch.ts";

export type { NativeProcess } from "@pe/agent-contracts";
export type SdkReceiptReader = (args: readonly string[], signal?: AbortSignal) => Promise<string>;
async function sdkResult<A>(args: readonly string[], read: SdkReceiptReader) {
  return parsePeRevitEnvelope<A>(await read(args), args, peRevitLauncher());
}

const sdkVerdictSchema = z.enum(OP_RESULT_STATES);
const terminalVerdictSchema = z.enum(BridgeWireVerdictsTerminal);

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
  const envelope = await sdkResult<unknown>(sessionListArgv({ pid }), read);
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
  observation: Extract<ReceiptFact, { kind: "native" }>;
}> {
  const args = nativeReceiptArgs(step.id, original, step.key);
  const evidence = await sdkResult<OpReceiptResponseResult | OpReceiptResult | OpStateResult>(
    args,
    read,
  );
  const result = evidence.result;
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
      observation,
    };
  if (!("error" in response)) return unchanged();
  const { error, statusCode: status, outcome: nativeOutcome } = response;
  if (receipt.data.verdict === "cancelled" && status === 499)
    return { step: { ...terminal, state: "cancelled", error, status }, evidence, observation };
  // The typed outcome establishes whether the operation was dispatched.
  if (
    nativeOutcome &&
    ["CancelledBeforeDispatch", "RefusedQueueUnresponsive", "RefusedQueueDisposed"].includes(
      nativeOutcome,
    )
  )
    return {
      step: { ...terminal, state: "failed", error, status, nativeOutcome, notDispatched: true },
      evidence,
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
      observation,
    };
  return unchanged();
}
