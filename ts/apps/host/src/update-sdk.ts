import { opResultArgv, type Envelope } from "@pe/host-contracts/pe-revit-contract";
import { z } from "zod";
import { validateReceipt, type Admission } from "./update-record.ts";
import { failureDiagnostic, said } from "./update-status.ts";

export const READ_MS = 10_000;
export type UpdateRunner = (
  args: string[],
  detached?: boolean,
  readerPath?: string,
) => Promise<Envelope<unknown>>;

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

export async function readReceipt(run: UpdateRunner, record: Admission) {
  const args = opResultArgv({ requestId: record.requestId });
  const readerPath = record.receipt?.readerPath;
  // Prefer the installed CLI when it answers. Its terminal read lets the SDK retire the staged reader.
  const envelope = await bounded(run(args), READ_MS).catch((error: unknown) => {
    if (!readerPath) throw error;
    return bounded(run(args, false, readerPath), READ_MS);
  });
  const result = z
    .object({
      requestId: z.string(),
      state: z.string(),
      response: z.object({
        requestId: z.string(),
        key: z.literal("update.apply"),
        result: z.unknown(),
        code: z.string().nullable().optional(),
        detail: z.string().nullable().optional(),
      }),
    })
    .parse(envelope.result);
  if (result.requestId !== record.requestId || result.response.requestId !== record.requestId)
    throw Error("op result returned a different update request.");
  const receipt = validateReceipt(result.response.result, record.requestId, record.planId);
  if (receipt.state !== result.state)
    throw Error("The SDK disagreed with its own update receipt state.");
  if (envelope.diagnostics.length && receipt.state === "running") throw Error(said(envelope));
  return { receipt, error: failureDiagnostic(receipt, envelope, result.response) };
}
