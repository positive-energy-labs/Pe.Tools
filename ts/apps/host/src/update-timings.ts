import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { updateTimingReportSchema, updateTimingSchema } from "@pe/host-contracts/agent";
import type { UpdateReceipt } from "@pe/host-contracts/pe-revit-contract";
import type { ReceiptFact } from "./host-facts.ts";
import type { Receipt } from "./update-record.ts";
import type { UpdateFact } from "./update-reader-contract.ts";
import { observedRevitStart } from "./update-startup.ts";

const int = z.number().int();
const timestamp = z.string().regex(/^\d{1,20}$/);
const record = updateTimingReportSchema.extend({
  successor: z
    .object({
      pid: int.positive(),
      instanceId: z.uuid(),
      hostStartedUtc: z.string(),
      hostStartedTicks: timestamp,
      frequency: int.positive(),
      pageRequested: z.boolean(),
      revitSessions: z.array(z.string()),
    })
    .nullish(),
});
type Timing = z.infer<typeof updateTimingSchema>;
const importMarker = updateTimingSchema
  .pick({ status: true, observedAtUtc: true, durationMs: true, detail: true })
  .extend({ pid: int });
const trayMarker = z.object({
  instanceId: z.uuid(),
  status: z.enum(["ready", "failed"]),
  timestamp,
  detail: z.string().nullable(),
});
const revitMarker = z.object({ pid: int, connections: z.record(z.string(), z.string()) });

const nonNegInt = (n: number | null | undefined): n is number =>
  n != null && Number.isSafeInteger(n) && n >= 0;

async function read<S extends z.ZodType>(path: string, schema: S): Promise<z.infer<S> | null> {
  try {
    return schema.parse(JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")));
  } catch {
    return null;
  }
}

const row = (
  phase: string,
  status: Timing["status"],
  durationMs: number | null = null,
  detail: string | null = null,
  observedAtUtc: string | null = null,
): Timing => ({ phase, status, durationMs, detail, observedAtUtc, fileCount: null });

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
  if (!successor || !serviceFile) {
    const missing = timings.some((t) => t.phase === "host-start" && t.status === "skipped")
      ? "skipped"
      : "unobserved";
    const trailing = ["first-run-unpack", "tray-window-ready", "revit-add-in-ready"];
    return { ...summary, timings: [...timings, ...trailing.map((p) => row(p, missing))] };
  }
  const [unpack, tray, revit] = await Promise.all([
    read(`${serviceFile}.${successor.pid}.unpack.json`, importMarker),
    read(`${serviceFile}.${successor.instanceId}.renderer.json`, trayMarker),
    read(`${serviceFile}.${successor.pid}.revit.json`, revitMarker),
  ]);
  const started = Date.parse(successor.hostStartedUtc);
  const since = (at?: string | null) => (at ? Date.parse(at) - started : NaN);
  const ticks = tray ? BigInt(tray.timestamp) - BigInt(successor.hostStartedTicks) : -1n;
  const addins = successor.revitSessions.map((session) => {
    const observed = revit?.pid === successor.pid ? revit.connections[session] : undefined;
    const ms = since(observed);
    return ms >= 0
      ? row("revit-add-in-ready", "measured", ms, session, observed)
      : row("revit-add-in-ready", "unobserved", null, session);
  });
  return {
    ...summary,
    timings: [
      ...timings,
      unpack?.pid === successor.pid && since(unpack.observedAtUtc) >= 0
        ? row(
            "first-run-unpack",
            unpack.status,
            unpack.durationMs,
            unpack.detail,
            unpack.observedAtUtc,
          )
        : row("first-run-unpack", "unobserved"),
      !successor.pageRequested
        ? row("tray-window-ready", "skipped")
        : tray?.instanceId === successor.instanceId && ticks >= 0
          ? row(
              "tray-window-ready",
              tray.status === "ready" ? "measured" : "failed",
              Number((ticks * 1000n) / BigInt(successor.frequency)),
              tray.detail ?? "Tray renderer handshake, before route data.",
            )
          : row("tray-window-ready", "unobserved"),
      ...(addins.length ? addins : [row("revit-add-in-ready", "skipped")]),
    ],
  };
}

type UsageCounters = Extract<ReceiptFact, { kind: "usage" }>["counters"];
/** Measured update phases the field cares about, by the SDK's phase name. */
export const updatePhaseCounters = {
  download: "downloadMs",
  "handoff-wait": "handoffWaitMs",
  "windows-installer": "installMs",
  "package-verification": "packageVerificationMs",
  "file-removal": "fileRemovalMs",
  "file-copy": "fileCopyMs",
  "host-start": "hostStartMs",
  "tray-window-ready": "trayReadyMs",
  "package-digest": "packageDigestMs",
  "first-run-unpack": "firstRunUnpackMs",
  "revit-sdk-bridge-ready": "revitBridgeWaitMs",
  "document-reopen": "documentReopenMs",
  "revit-add-in-ready": "lastRevitAddinReadyMs",
} as const satisfies Record<string, keyof UsageCounters>;

export const installerCounters = {
  InstallValidate: "installValidateMs",
  ProcessComponents: "processComponentsMs",
  InstallFinalize: "installFinalizeMs",
  CostFinalize: "costFinalizeMs",
  WriteRegistryValues: "writeRegistryMs",
  RemoveRegistryValues: "removeRegistryMs",
} as const satisfies Record<string, keyof UsageCounters>;

const failedPhaseCounters = {
  "host-start": "failedHostStartMs",
  "windows-installer": "failedInstallMs",
} as const;
const fileCountCounters = { "file-copy": "filesCopied", "file-removal": "filesRemoved" } as const;

export type UpdateTimingsReader = (receipt: Receipt) => ReturnType<typeof readUpdateTimings>;

/** Journal windows include staging and concurrent recovery. Never sum them with subphases. */
function journalWindows(legs: Receipt["legs"]) {
  const at = (name: string, ...statuses: string[]) =>
    legs.find((l) => l.name === name && (!statuses.length || statuses.includes(l.status)))
      ?.observedAtUtc;
  const handoff = at("handoff");
  const start = at("install", "started");
  const result = at("install", "ok", "failed");
  const done = at("done");
  const between = (a?: string, b?: string) => {
    const ms = a && b ? Date.parse(b) - Date.parse(a) : -1;
    return ms >= 0 ? ms : undefined;
  };
  return {
    journalSpanMs: between(
      legs.find((l) => Number.isFinite(Date.parse(l.observedAtUtc)))?.observedAtUtc,
      done,
    ),
    downloadToHandoffMs: between(at("download", "ok"), handoff),
    handoffToInstallMs: between(handoff, start),
    handoffToHostReadyMs: between(handoff, at("successor", "ok")),
    installWallMs: between(start, result),
    installResultToDoneMs: between(result, done),
    // The SDK can relaunch Revit itself after the install result. Never infer who opened it.
    ...(handoff && result && observedRevitStart(handoff, result)
      ? { revitStartBeforeInstallResult: true as const }
      : {}),
  };
}

export async function updateDurations(
  fact: { receipt: Receipt | null; elapsedMs: number | null },
  readTimings?: UpdateTimingsReader,
): Promise<UsageCounters> {
  const counters: Record<string, number> = {};
  const receipt = fact.receipt;
  const saved = receipt && readTimings ? await readTimings(receipt).catch(() => null) : null;
  const published = receipt?.timings;
  const allRows = [...(saved?.timings ?? []), ...(published?.phases ?? [])];
  for (const [phase, key] of Object.entries(updatePhaseCounters)) {
    // A sidecar and its receipt repeat the same measurements. Use one source per phase.
    const source =
      (saved?.timings.some((r) => r.phase === phase && r.status === "measured")
        ? saved.timings
        : published?.phases) ?? [];
    const phaseRows = source.filter((r) => r.phase === phase);
    const measured = phaseRows.filter((r) => r.status === "measured");
    const durations = measured.map((r) => r.durationMs).filter(nonNegInt);
    if (!durations.length) {
      const failedKey = failedPhaseCounters[phase as keyof typeof failedPhaseCounters];
      const ms =
        failedKey && allRows.find((r) => r.phase === phase && r.status === "failed")?.durationMs;
      if (failedKey && nonNegInt(ms)) counters[failedKey] = ms;
      continue;
    }
    const countKey = fileCountCounters[phase as keyof typeof fileCountCounters];
    if (countKey && nonNegInt(measured[0]?.fileCount)) counters[countKey] = measured[0].fileCount;
    if (phase === "revit-add-in-ready" && durations.length !== phaseRows.length) continue;
    // Sequential restore calls measure individual waits. Add-in observations share a host epoch.
    const total =
      phase === "revit-add-in-ready"
        ? Math.max(...durations)
        : phase === "revit-sdk-bridge-ready" || phase === "document-reopen"
          ? durations.reduce((a, b) => a + b)
          : durations[0];
    if (Number.isSafeInteger(total)) counters[key] = total;
  }
  const actions = saved?.installerActions ?? published?.installerActions ?? [];
  for (const [name, key] of Object.entries(installerCounters)) {
    const ms = actions.find((entry) => entry.name === name)?.durationMs;
    if (nonNegInt(ms)) counters[key] = ms;
  }
  return {
    ...counters,
    ...journalWindows(receipt?.legs ?? []),
    ...(fact.elapsedMs === null ? {} : { durationMs: fact.elapsedMs }),
  };
}

/** Keep one outcome per request. A measured phase can prove an overrun even
 * when a restarted host has no admission timestamp. It cannot prove a fast update. */
export function updateDiagnostic(
  state: Extract<UpdateFact, { kind: "settled" }>["state"],
  counters: UsageCounters,
): UsageCounters {
  const exceeded = Object.entries(counters).some(
    ([k, ms]) => k.endsWith("Ms") && typeof ms === "number" && ms > 120_000,
  );
  const over =
    counters.durationMs == null ? (exceeded ? true : undefined) : counters.durationMs > 120_000;
  return {
    ...(over == null ? {} : { updateOverBudget: over }),
    ...(state !== "ok"
      ? { updateDiagnostic: state }
      : over
        ? { updateDiagnostic: "slow" as const }
        : {}),
  };
}
