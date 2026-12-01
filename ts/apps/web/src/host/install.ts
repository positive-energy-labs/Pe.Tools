import { hostFetch } from "@pe/web-kernel/host/runtime";
import { Schema } from "effect";
import { readPeError } from "@pe/host-contracts/pe-api";
import { hostProbeDataSchema } from "@pe/host-contracts/operation-types";
import type { AppSurface } from "@pe/agent-contracts";
/** Update mutation only. Machine owns checks and durable receipt recovery. */
export async function acknowledgeUpdate(planId: string, surface: AppSurface): Promise<void> {
  const response = await hostFetch("/host/update", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ planId, surface }),
  });
  const body = (await response.json()) as {
    accepted?: boolean;
    requestId?: string;
    error?: string;
  };
  if (!response.ok || body.accepted !== true || !body.requestId || body.error)
    throw new Error(
      `${body.error ?? `update admission failed (${response.status})`}${body.requestId ? ` (request ${body.requestId})` : ""}`,
    );
}

export async function respondToUpdate(requestId: string, action: "dismiss" | "abandon") {
  const response = await hostFetch("/host/update", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId, action }),
  });
  if (!response.ok) throw Error("The update changed. Check its current status in Settings.");
}

export async function recheckUpdate(): Promise<void> {
  const response = await hostFetch("/host/update?recheck=1");
  const body = (await response.json()) as { planLeg?: { error: string | null } };
  if (!response.ok || body.planLeg?.error)
    throw Error(body.planLeg?.error ?? `Update check failed (${response.status}).`);
}

export type SuccessorProbe = "down" | "same" | "successor";
const decodeHostProcess = Schema.decodeUnknownSync(
  Schema.Struct({
    processId: hostProbeDataSchema.fields.processId,
    version: hostProbeDataSchema.fields.version,
  }),
);

/**
 * Read process identity after a disconnect. The installer can bring back the previous version,
 * and a new host can answer before this page's subscription recovers.
 */
export async function probeSuccessor(
  version: string | null,
  processId: number | null,
): Promise<SuccessorProbe> {
  try {
    const response = await hostFetch("/host/status", {
      signal: AbortSignal.timeout(3_000),
      cache: "no-store",
    });
    if (response.status === 403)
      return (await readPeError(response)).code === "runtime.owner-mismatch" ? "successor" : "down";
    if (!response.ok) return "down";
    const next = decodeHostProcess(await response.json());
    return (processId !== null && next.processId !== undefined && next.processId !== processId) ||
      (version !== null && next.version !== version)
      ? "successor"
      : "same";
  } catch {
    return "down";
  }
}
