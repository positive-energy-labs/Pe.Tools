import { readFile } from "node:fs/promises";
import { z } from "zod";
import { updateTimingSchema, type UpdateTimingReport } from "@pe/agent-contracts";
import type { UpdateReceipt } from "@pe/host-contracts/pe-revit-contract";

const timestamp = z.string().regex(/^\d{1,20}$/);
type Timing = z.infer<typeof updateTimingSchema>;
const importMarker = updateTimingSchema
  .pick({ status: true, observedAtUtc: true, durationMs: true, detail: true })
  .extend({ pid: z.number().int() });
const trayMarker = z.object({
  instanceId: z.uuid(),
  status: z.enum(["ready", "failed"]),
  timestamp,
  detail: z.string().nullable(),
});
const revitMarker = z.object({
  pid: z.number().int(),
  connections: z.record(z.string(), z.string()),
});

async function read<S extends z.ZodType>(path: string, schema: S): Promise<z.infer<S> | null> {
  try {
    return schema.parse(JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")));
  } catch {
    return null;
  }
}

/** Add Pe.Tools' own startup observations to the SDK's published timing snapshot. */
export async function readUpdateTimings(
  receipt: UpdateReceipt | null,
  serviceFile?: string,
): Promise<UpdateTimingReport | null> {
  if (receipt?.timingsStatus !== "published" || !receipt.timings) return null;
  const { successor, phases: timings, installerActions } = receipt.timings;
  const summary = { requestId: receipt.requestId, installerActions: [...installerActions] };
  const row = (
    phase: string,
    state: Timing["status"],
    durationMs: number | null = null,
    detail: string | null = null,
    observedAtUtc: string | null = null,
  ): Timing => ({ phase, status: state, durationMs, detail, observedAtUtc, fileCount: null });
  const phases = ["first-run-unpack", "tray-window-ready", "revit-add-in-ready"];
  if (!successor || !serviceFile) {
    const missing = timings.some((time) => time.phase === "host-start" && time.status === "skipped")
      ? "skipped"
      : "unobserved";
    return { ...summary, timings: [...timings, ...phases.map((phase) => row(phase, missing))] };
  }
  const [unpack, tray, revit] = await Promise.all([
    read(`${serviceFile}.${successor.pid}.unpack.json`, importMarker),
    z.uuid().safeParse(successor.instanceId).success
      ? read(`${serviceFile}.${successor.instanceId}.renderer.json`, trayMarker)
      : null,
    read(`${serviceFile}.${successor.pid}.revit.json`, revitMarker),
  ]);
  const started = Date.parse(successor.hostStartedUtc);
  const unpackRow =
    unpack?.pid === successor.pid &&
    unpack.observedAtUtc &&
    Date.parse(unpack.observedAtUtc) >= started
      ? row(
          "first-run-unpack",
          unpack.status,
          unpack.durationMs,
          unpack.detail,
          unpack.observedAtUtc,
        )
      : row("first-run-unpack", "unobserved");
  const elapsed =
    tray && timestamp.safeParse(successor.hostStartedTicks).success
      ? BigInt(tray.timestamp) - BigInt(successor.hostStartedTicks)
      : -1n;
  const window = !successor.pageRequested
    ? row("tray-window-ready", "skipped")
    : tray?.instanceId === successor.instanceId &&
        elapsed >= 0 &&
        Number.isSafeInteger(successor.frequency) &&
        successor.frequency > 0
      ? row(
          "tray-window-ready",
          tray.status === "ready" ? "measured" : "failed",
          Number((elapsed * 1000n) / BigInt(successor.frequency)),
          tray.detail ?? "Tray renderer handshake, before route data.",
        )
      : row("tray-window-ready", "unobserved");
  const addins = successor.revitSessions.map((session) => {
    const observed = revit?.pid === successor.pid ? revit.connections[session] : undefined;
    const elapsed = observed ? Date.parse(observed) - started : NaN;
    return elapsed >= 0
      ? row("revit-add-in-ready", "measured", elapsed, session, observed)
      : row("revit-add-in-ready", "unobserved", null, session);
  });
  return {
    ...summary,
    timings: [
      ...timings,
      unpackRow,
      window,
      ...(addins.length ? addins : [row("revit-add-in-ready", "skipped")]),
    ],
  };
}
