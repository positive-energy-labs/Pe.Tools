import { execHostFile } from "@pe/host-internal/host-child";
import { z } from "zod";

const transitions = z.array(z.tuple([z.number().int(), z.number().int()])).max(128);

/** The host was awake at admission and settlement. Incomplete or ambiguous
 * sleep/resume pairs cannot establish how much time to subtract. */
export function standbyDurations(
  start: number,
  end: number,
  events: readonly (readonly [number, number])[],
) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return {};
  let last = start;
  let expected = 0;
  let standbyMs = 0;
  for (const [id, at] of events) {
    if (!Number.isSafeInteger(at) || at < last || at > end) return {};
    if (expected) {
      if (id !== expected) return {};
      standbyMs += at - last;
      expected = 0;
    } else if (id === 42 || id === 506) {
      expected = id === 42 ? 107 : 507;
    } else return {};
    last = at;
  }
  return expected ? {} : { standbyMs, outsideStandbyMs: end - start - standbyMs };
}

/** Once per settled update, outside the installer and startup paths. Only the
 * aggregate durations enter the receipt. Never request wake sources or messages. */
export async function readUpdateStandby(finishedAt: string | undefined, elapsedMs: number | null) {
  if (
    process.platform !== "win32" ||
    !finishedAt ||
    elapsedMs == null ||
    !Number.isSafeInteger(elapsedMs) ||
    elapsedMs <= 0 ||
    elapsedMs > 86_400_000
  )
    return {};
  const end = Date.parse(finishedAt);
  if (!Number.isFinite(end)) return {};
  const start = end - elapsedMs;
  const query = `
    $ErrorActionPreference = 'Stop'
    $from = [DateTimeOffset]::FromUnixTimeMilliseconds(${start}).UtcDateTime
    $to = [DateTimeOffset]::FromUnixTimeMilliseconds(${end}).UtcDateTime
    if ((Get-WinEvent -LogName System -Oldest -MaxEvents 1).TimeCreated.ToUniversalTime() -gt $from) { exit 1 }
    try {
      $rows = @(Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-Power'; Id=42,107,506,507; StartTime=$from; EndTime=$to} -Oldest -MaxEvents 129)
    } catch {
      if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw }
      $rows = @()
    }
    $pairs = @(foreach ($row in $rows) { ,@($row.Id, ([DateTimeOffset]$row.TimeCreated).ToUnixTimeMilliseconds()) })
    ConvertTo-Json -InputObject $pairs -Compress`;
  try {
    const { stdout } = await execHostFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", query],
      { windowsHide: true, timeout: 2500, maxBuffer: 16_384 },
    );
    return standbyDurations(start, end, transitions.parse(JSON.parse(stdout)));
  } catch {
    return {};
  }
}
