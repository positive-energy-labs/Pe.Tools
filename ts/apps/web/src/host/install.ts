import { hostFetch } from "@pe/web-kernel/host/runtime";
import { Schema } from "effect";
import { z } from "zod";
import { readPeError } from "@pe/host-contracts/pe-api";
import { hostProbeDataSchema } from "@pe/host-contracts/operation-types";
import {
  updateTimingReportSchema,
  type AppSurface,
  type UpdateTimingReport,
} from "@pe/host-contracts/agent";
const updateReply = z.object({
  accepted: z.boolean().optional(),
  requestId: z.string().optional(),
  error: z.string().optional(),
});

/** Update mutation only. Machine owns checks and durable receipt recovery. */
export async function acknowledgeUpdate(planId: string, surface: AppSurface): Promise<void> {
  const response = await hostFetch("/host/update", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ planId, surface }),
  });
  const body = updateReply.safeParse(await response.json()).data;
  if (!response.ok || body?.accepted !== true || !body.requestId || body.error)
    throw Error(body?.error ?? "Tools could not start the update.");
}

export function setAutomaticUpdates(enabled: boolean) {
  return updateAction({ enabled: z.boolean().parse(enabled) }, "/host/update/automatic");
}

async function updateAction(body: object, path = "/host/update") {
  const response = await hostFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const error = updateReply.safeParse(await response.json().catch(() => null)).data;
    throw Error(
      error?.error ??
        (path === "/host/update/automatic"
          ? `Switch refused (${response.status}).`
          : "The update changed. Check its current status in Settings."),
    );
  }
}

export function respondToUpdate(requestId: string, action: "dismiss" | "abandon" | "shown") {
  return updateAction({ requestId, action });
}

export function resumeAutomaticUpdate(version: string) {
  return updateAction({ version, action: "resume" });
}

export async function recheckUpdate(): Promise<void> {
  const response = await hostFetch("/host/update?recheck=1");
  const body = z
    .object({ planLeg: z.object({ error: z.string().nullable() }).optional() })
    .parse(await response.json());
  if (!response.ok || body.planLeg?.error)
    throw Error(body.planLeg?.error ?? `Update check failed (${response.status}).`);
}

export async function readSavedUpdateTimings(
  signal: AbortSignal,
): Promise<UpdateTimingReport | null> {
  const response = await hostFetch("/host/update?timings=1", { signal });
  if (!response.ok) return null;
  const body = z
    .object({ updateTimings: z.unknown().optional() })
    .safeParse(await response.json()).data;
  const timings = updateTimingReportSchema.safeParse(body?.updateTimings);
  return timings.success ? timings.data : null;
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
