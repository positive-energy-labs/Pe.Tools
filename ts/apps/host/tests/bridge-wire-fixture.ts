import type { Observed, Touched } from "@pe/agent-contracts";
import { recordDecodedTerminal } from "../src/action-dispatch.ts";
import { decodeBridgeWireReply } from "../src/sdk-bridge-transport.ts";

/**
 * Decode a simulated Revit bridge HTTP reply through the real wire decoder so test fixtures
 * mint `VerifiedNativeEvidence` from serialized wire bytes just like production `sdk-bridge.ts`.
 */
export async function recordBridgeWireReply(
  requestId: string,
  key: string,
  reply: {
    readonly verdict?: "ok" | "failed" | "cancelled" | "refused";
    readonly code?: string;
    readonly detail?: string;
    readonly result?: unknown;
    readonly touched?: Touched;
    readonly evidence?: Observed;
  } = {},
): Promise<string> {
  const verdict = reply.verdict ?? "ok";
  const raw = JSON.stringify({
    verdict,
    requestId,
    key,
    ...(reply.code !== undefined ? { code: reply.code } : {}),
    ...(reply.detail !== undefined ? { detail: reply.detail } : {}),
    ...(verdict === "ok" ? { result: reply.result ?? null } : {}),
    ...(reply.touched !== undefined ? { touched: reply.touched } : {}),
    ...(reply.evidence !== undefined ? { evidence: reply.evidence } : {}),
  });
  const decoded = decodeBridgeWireReply(raw, requestId, key);
  if (!decoded?.terminal || !decoded.wireEvidence)
    throw Error(`Simulated bridge reply for '${key}' failed wire decode`);
  await recordDecodedTerminal(requestId, {
    transport: "bridge",
    ...decoded.terminal,
    wireEvidence: decoded.wireEvidence,
  });
  return raw;
}
