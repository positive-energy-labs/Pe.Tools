import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { updateTimingReportSchema, updateTimingSchema } from "@pe/host-contracts/agent";
import type { UpdateProgress, UpdateReceipt } from "@pe/host-contracts/pe-revit-contract";

import type { ReceiptFact } from "./host-facts.ts";
import type { Receipt } from "./update-record.ts";
import type { UpdateFact } from "./update-reader-contract.ts";
import { observedRevitStart } from "./update-startup.ts";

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

async function savedTimings(receipt: UpdateReceipt | UpdateProgress) {
  if ("phases" in receipt) {
    const { phases, ...rest } = receipt.timings;
    return record.parse({ requestId: receipt.requestId, timings: phases, ...rest });
  }
  if (
    !new RegExp(`^${receipt.requestId}\\.\\d+-\\d+\\.started\\.json$`).test(
      basename(receipt.receiptPath),
    )
  )
    return null;
  return read(receipt.receiptPath + ".timings.json", record);
}

/** Timings can arrive after a terminal step. Read the request and its witnesses on demand. */
export async function readUpdateTimings(
  receipt: UpdateReceipt | UpdateProgress | null,
  serviceFile?: string,
) {
  if (!receipt || !z.uuid().safeParse(receipt.requestId).success) return null;
  const saved = await savedTimings(receipt);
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

type UsageCounters = Extract<ReceiptFact, { kind: "usage" }>["counters"];
/** Measured update phases the field cares about, by the SDK's phase name. */
const updatePhaseCounters = {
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

const installerCounters = {
  InstallValidate: "installValidateMs",
  ProcessComponents: "processComponentsMs",
  InstallFinalize: "installFinalizeMs",
  CostFinalize: "costFinalizeMs",
  WriteRegistryValues: "writeRegistryMs",
  RemoveRegistryValues: "removeRegistryMs",
} as const satisfies Record<string, keyof UsageCounters>;

export type UpdateTimingsReader = (
  receipt: Receipt | UpdateProgress,
) => ReturnType<typeof readUpdateTimings>;

/** Journal windows include staging and concurrent recovery. Never sum them with subphases. */
function journalWindows(receipt: Receipt | UpdateProgress | null) {
  if (!receipt) return {};
  const legacy = "legs" in receipt ? receipt.legs : [];
  const step = (phase: UpdateProgress["phases"][number]["phase"]) =>
    "phases" in receipt ? receipt.phases.find((row) => row.phase === phase) : undefined;
  const leg = (name: Receipt["legs"][number]["name"], status?: string) =>
    legacy.find((row) => row.name === name && (!status || row.status === status));
  const download = step("dispatch") ?? leg("download", "ok");
  const handoff = step("handoff") ?? leg("handoff");
  const start = step("install") ?? leg("install", "started");
  const result = step("successor") ?? leg("install", "ok") ?? leg("install", "failed");
  const done = step("done") ?? leg("done");
  const ready =
    leg("successor", "ok") ??
    receipt.timings?.phases.find((row) => row.phase === "host-start" && row.status === "measured");
  const between = (from?: string, to?: string) => {
    if (!from || !to) return undefined;
    const ms = Date.parse(to) - Date.parse(from);
    return ms >= 0 ? ms : undefined;
  };
  return {
    journalSpanMs: between(
      (step("admission") ?? legacy.find((leg) => Number.isFinite(Date.parse(leg.observedAtUtc))))
        ?.observedAtUtc,
      done?.observedAtUtc,
    ),
    downloadToHandoffMs: between(download?.observedAtUtc, handoff?.observedAtUtc),
    handoffToInstallMs: between(handoff?.observedAtUtc, start?.observedAtUtc),
    handoffToHostReadyMs: between(handoff?.observedAtUtc, ready?.observedAtUtc),
    installWallMs: between(start?.observedAtUtc, result?.observedAtUtc),
    installResultToDoneMs: between(result?.observedAtUtc, done?.observedAtUtc),
    // Released updaters could relaunch Revit after the install result.
    ...(handoff && result && observedRevitStart(handoff.observedAtUtc, result.observedAtUtc)
      ? { revitStartBeforeInstallResult: true as const }
      : {}),
  };
}

export async function updateDurations(
  fact: { receipt: Receipt | UpdateProgress | null; elapsedMs: number | null },
  readTimings?: UpdateTimingsReader,
): Promise<UsageCounters> {
  const counters: Record<string, number> = {};
  const receipt = fact.receipt;
  let saved = null;
  try {
    if (receipt && readTimings) saved = await readTimings(receipt);
  } catch {
    // An unavailable witness must never suppress the outcome or the journal's own timings.
  }
  const published = receipt?.timings;
  for (const [phase, key] of Object.entries(updatePhaseCounters)) {
    // A sidecar and its receipt repeat the same measurements. Use one source per phase.
    const rows = saved?.timings.some((row) => row.phase === phase && row.status === "measured")
      ? saved.timings
      : published?.phases;
    const durations = (rows ?? []).flatMap((row) =>
      row.phase === phase &&
      row.status === "measured" &&
      row.durationMs !== null &&
      Number.isSafeInteger(row.durationMs) &&
      row.durationMs >= 0
        ? [row.durationMs]
        : [],
    );
    if (!durations.length) {
      const failed = [...(saved?.timings ?? []), ...(published?.phases ?? [])].find(
        (row) => row.phase === phase && row.status === "failed",
      );
      if (
        failed?.durationMs != null &&
        Number.isSafeInteger(failed.durationMs) &&
        failed.durationMs >= 0
      ) {
        if (phase === "host-start") counters.failedHostStartMs = failed.durationMs;
        if (phase === "windows-installer") counters.failedInstallMs = failed.durationMs;
      }
      continue;
    }
    const count = rows?.find((row) => row.phase === phase && row.status === "measured")?.fileCount;
    if (count != null && Number.isSafeInteger(count) && count >= 0) {
      if (phase === "file-copy") counters.filesCopied = count;
      if (phase === "file-removal") counters.filesRemoved = count;
    }
    if (
      phase === "revit-add-in-ready" &&
      durations.length !== rows?.filter((row) => row.phase === phase).length
    )
      continue;
    // Sequential restore calls measure individual waits. Add-in observations share a host epoch.
    const total =
      phase === "revit-add-in-ready"
        ? durations.reduce((a, b) => Math.max(a, b))
        : phase === "revit-sdk-bridge-ready" || phase === "document-reopen"
          ? durations.reduce((a, b) => a + b)
          : durations[0];
    if (Number.isSafeInteger(total)) counters[key] = total;
  }
  const actions = saved?.installerActions ?? published?.installerActions ?? [];
  for (const [name, key] of Object.entries(installerCounters)) {
    const action = actions.find((entry) => entry.name === name);
    if (action && Number.isSafeInteger(action.durationMs) && action.durationMs >= 0)
      counters[key] = action.durationMs;
  }
  return {
    ...counters,
    ...journalWindows(receipt),
    ...(fact.elapsedMs === null ? {} : { durationMs: fact.elapsedMs }),
  };
}

/** Keep one outcome per request. A measured phase can prove an overrun even
 * when a restarted host has no admission timestamp. It cannot prove a fast update. */
export function updateDiagnostic(
  state: Extract<UpdateFact, { kind: "settled" }>["state"],
  counters: UsageCounters,
): UsageCounters {
  const limit = 120_000;
  const exceeded = Object.entries(counters).some(
    ([key, ms]) => key.endsWith("Ms") && typeof ms === "number" && ms > limit,
  );
  const over =
    counters.durationMs == null ? (exceeded ? true : undefined) : counters.durationMs > limit;
  return {
    ...(over == null ? {} : { updateOverBudget: over }),
    ...(state !== "ok"
      ? { updateDiagnostic: state }
      : over
        ? { updateDiagnostic: "slow" as const }
        : {}),
  };
}
