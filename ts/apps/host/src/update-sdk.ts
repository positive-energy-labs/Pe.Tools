import {
  decodeUpdateProgress,
  decodeVerbEnvelope,
  opResultArgv,
  SESSION_FILES_ROOT_ENV,
  updateProgressRelativePath,
  type Envelope,
} from "@pe/host-contracts/pe-revit-contract";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { osLocalAppDataRoot } from "./desktop-config.ts";
import { validateReceipt, type Admission } from "./update-record.ts";
import { failureDiagnostic, said } from "./update-status.ts";

export const READ_MS = 10_000;
export type UpdateRunner = (args: string[], detached?: boolean) => Promise<Envelope<unknown>>;

export async function bounded<A>(read: Promise<A>, ms: number, signal?: AbortSignal): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal?.reason);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => reject(Error("The updater did not answer in time.")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

export class UnknownUpdateRequest extends Error {}

type Lookup = Pick<Admission, "requestId" | "planId">;

function progressFile(requestId: string, redirect = process.env[SESSION_FILES_ROOT_ENV]) {
  const local = osLocalAppDataRoot();
  const root = redirect
    ? redirect
        .split(";")
        .map((part) => part.trim())
        .find(Boolean)
    : local && join(local, "Pe.Revit.Sdk", "sessions");
  if (!root) throw Error("The primary SDK session folder is unavailable.");
  return join(root, updateProgressRelativePath(requestId));
}

function progressOf(value: unknown, { requestId, planId }: Lookup) {
  const progress = decodeUpdateProgress(value, requestId, planId);
  const identities = [
    progress.origin,
    progress.stub,
    progress.installer,
    progress.timings.successor,
  ];
  if (
    progress.phases[0]?.phase !== "admission" ||
    identities.some(
      (identity) =>
        identity &&
        (!Number.isSafeInteger(identity.pid) ||
          identity.pid <= 0 ||
          !Number.isFinite(Date.parse(identity.processStartUtc ?? ""))),
    )
  )
    throw Error("Invalid update progress identity.");
  return {
    progress,
    receipt: null,
    error: progress.code ? (progress.detail ?? progress.code) : null,
  };
}

/** A file survives a lost acknowledgement and replacement of the installed CLI. Only
 * the SDK can distinguish PID reuse from the same writer after a prolonged silence. */
export async function readReceipt(run: UpdateRunner, record: Lookup, redirect?: string) {
  const { requestId, planId } = record;
  const path = progressFile(requestId, redirect);
  const read = async () =>
    progressOf(JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")), record);
  let direct = await read().catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  while (direct) {
    const { progress } = direct;
    if (progress.state !== "running") return direct;
    const writer = progress.stub ?? progress.origin;
    try {
      process.kill(writer.pid, 0);
      if (Date.now() - Date.parse(progress.phases.at(-1)!.observedAtUtc) < 30_000) return direct;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") break;
    }
    // Exit can race the terminal rename or a change of writer at handoff.
    direct = await read();
    const latest = direct.progress;
    const owner = latest.stub ?? latest.origin;
    if (latest.state !== "running") return direct;
    if (owner.pid !== writer.pid || owner.processStartUtc !== writer.processStartUtc) continue;
    return {
      ...direct,
      progress: { ...latest, state: "abandoned" as const, code: "update.stub-lost" },
      error: "The updater exited without a terminal result.",
    };
  }

  // Released 0.7.43–47 updaters only have op receipts. A new attempt can also
  // publish between ENOENT and the lookup.
  const envelope = await bounded(run(opResultArgv({ requestId })), READ_MS);
  if (!direct && envelope.diagnostics.some((d) => d.code === "op.unknown-request"))
    throw new UnknownUpdateRequest(said(envelope));
  const { result } = decodeVerbEnvelope("op result", envelope);
  if ("phases" in result) {
    if (result.state === "ok" && envelope.exitCode !== 0) throw Error(said(envelope));
    return progressOf(result, record);
  }
  if (
    direct ||
    !("response" in result) ||
    result.requestId !== requestId ||
    result.receipt.requestId !== requestId ||
    result.response.requestId !== requestId ||
    result.receipt.key !== "update.apply" ||
    result.response.key !== "update.apply"
  )
    throw Error("op result returned a different update request.");
  const receipt = validateReceipt(result.response.result, requestId, planId);
  if (
    result.state !== receipt.state ||
    (receipt.state === "ok" &&
      (result.receipt.verdict !== "ok" ||
        result.response.verdict !== "ok" ||
        envelope.exitCode !== 0))
  )
    throw Error("The SDK returned conflicting update results.");
  if (envelope.diagnostics.length && receipt.state === "running") throw Error(said(envelope));
  return {
    receipt,
    progress: undefined,
    error: failureDiagnostic(receipt, envelope, result.response),
  };
}
