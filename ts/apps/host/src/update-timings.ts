import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { updateTimingReportSchema, updateTimingSchema } from "@pe/host-contracts/agent";
import type { UpdateReceipt } from "@pe/host-contracts/pe-revit-contract";

const timestamp = z.string().regex(/^\d{1,20}$/);
const record = updateTimingReportSchema.extend({
  successor: z
    .object({
      pid: z.number().int().positive(),
      instanceId: z.uuid(),
      hostStartedUtc: z.string(),
      hostStartedTicks: timestamp,
      frequency: z.number().int().positive(),
      pageRequested: z.boolean(),
      revitSessions: z.array(z.string()),
    })
    .nullish(),
});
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

/** Timings can arrive after a terminal step. Read the request and its witnesses on demand. */
export async function readUpdateTimings(receipt: UpdateReceipt | null, serviceFile?: string) {
  if (
    !receipt ||
    !z.uuid().safeParse(receipt.requestId).success ||
    !new RegExp(`^${receipt.requestId}\\.\\d+-\\d+\\.started\\.json$`).test(
      basename(receipt.receiptPath),
    )
  )
    return null;
  const saved = await read(receipt.receiptPath + ".timings.json", record);
  if (!saved || saved.requestId !== receipt.requestId) return null;
  const { successor, timings, ...summary } = saved;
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
    read(`${serviceFile}.${successor.instanceId}.renderer.json`, trayMarker),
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
  const elapsed = tray ? BigInt(tray.timestamp) - BigInt(successor.hostStartedTicks) : -1n;
  const window = !successor.pageRequested
    ? row("tray-window-ready", "skipped")
    : tray?.instanceId === successor.instanceId && elapsed >= 0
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
