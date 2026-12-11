import {
  nativeReceiptResponseSchema,
  observedSchema,
  touchedSchema,
} from "@pe/host-contracts/agent";
import {
  BridgeWireCodes,
  BridgeWireRoutes,
  BridgeWireVerdictsAll,
} from "@pe/host-contracts/pe-revit-contract";
import { Schema } from "effect";
import { z } from "zod";
import type { BridgeNativeTerminalFields } from "./action-dispatch.ts";

export type SdkEndpoint = { readonly port: number; readonly token: string };
export type SdkOpAvailability = "reached" | "not-sent" | "uncertain";
export const SDK_OP_BODY_LIMIT = 16 * 1024 * 1024;

export class SdkBridgeExchange extends Schema.TaggedError<SdkBridgeExchange>()(
  "SdkBridgeExchange",
  {
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {}

const opFrame = z.object({
  verdict: z.enum(BridgeWireVerdictsAll),
  requestId: z.string().optional(),
  key: z.string().optional(),
  code: z.string().optional(),
  detail: z.string().optional(),
  result: z.unknown(),
  touched: z.unknown(),
  evidence: z.unknown(),
});
const lateFrame = opFrame.extend({ settledUtc: z.iso.datetime() });
export const sdkOpFrame = opFrame.extend({ late: z.unknown().optional() });
export type SdkOpFrame = z.infer<typeof sdkOpFrame>;

export const sdkOpPath = (requestId: string) =>
  BridgeWireRoutes.OpPrefix + encodeURIComponent(requestId);

/** Project a validated SDK receipt into the product journal's existing terminal facts. */
export function decodeSdkTerminal(frame: SdkOpFrame): BridgeNativeTerminalFields | undefined {
  if (frame.verdict === "ok" && frame.touched !== undefined) {
    const receipt = nativeReceiptResponseSchema.safeParse({
      payload: frame.result,
      touched: frame.touched,
      ...(frame.evidence !== undefined ? { evidence: frame.evidence } : {}),
    });
    if (!receipt.success || !("payload" in receipt.data)) return undefined;
    const { touched, evidence } = receipt.data;
    return { bridgeReply: "touched", touched, ...(evidence ? { nativeEvidence: evidence } : {}) };
  }
  const evidence = observedSchema.optional().safeParse(frame.evidence);
  const touched = touchedSchema.optional().safeParse(frame.touched);
  if (
    !evidence.success ||
    !touched.success ||
    (frame.verdict === "ok" && frame.result === undefined)
  )
    return undefined;
  return {
    ...(touched.data
      ? { bridgeReply: "touched", touched: touched.data }
      : { bridgeReply: "missing-touched" }),
    ...(evidence.data ? { nativeEvidence: evidence.data } : {}),
  };
}

const timedOutBeforeDispatch = (frame: Pick<SdkOpFrame, "verdict" | "code">) =>
  frame.verdict === "timed-out" && frame.code === BridgeWireCodes.TimedOutBeforeDispatch;

export const awaitsSdkSettlement = (frame: Pick<SdkOpFrame, "verdict" | "code">) =>
  frame.verdict === "started" ||
  frame.verdict === "abandoned" ||
  (frame.verdict === "timed-out" && !timedOutBeforeDispatch(frame));

export const isUnresolvedSdkFrame = (frame: Pick<SdkOpFrame, "verdict" | "code">) =>
  awaitsSdkSettlement(frame) ||
  frame.code === BridgeWireCodes.AttemptOutcomeUnknown ||
  frame.code === BridgeWireCodes.AttemptConflict ||
  frame.code === BridgeWireCodes.AttemptUnreceipted ||
  frame.code === BridgeWireCodes.AttemptResponseUnavailable ||
  frame.code === BridgeWireCodes.AttemptAnsweredElsewhere ||
  frame.code === BridgeWireCodes.AttemptEnded;

export const sdkNotDispatched = (frame: Pick<SdkOpFrame, "verdict" | "code">) =>
  (frame.verdict === "refused" && !isUnresolvedSdkFrame(frame)) ||
  timedOutBeforeDispatch(frame) ||
  (frame.verdict === "cancelled" && frame.code === BridgeWireCodes.CancelledBeforeDispatch);

export const sdkFailureStatus = ({ verdict, code }: Pick<SdkOpFrame, "verdict" | "code">) =>
  verdict === "cancelled"
    ? 499
    : verdict === "refused"
      ? code === BridgeWireCodes.QueueUnresponsive
        ? 423
        : 409
      : verdict === "timed-out"
        ? 504
        : 502;

/** An eventual result belongs to the receipt only when both frames identify the same attempt. */
export function matchingSdkFrame(frame: SdkOpFrame, requestId: string, key: string) {
  if (frame.requestId !== requestId || frame.key !== key) return undefined;
  const late = lateFrame.safeParse(frame.late).data;
  return late?.requestId === requestId &&
    late.key === key &&
    awaitsSdkSettlement(frame) &&
    !isUnresolvedSdkFrame(late)
    ? late
    : frame;
}
