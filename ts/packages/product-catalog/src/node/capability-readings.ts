import { capabilityRecentSchema, type CapabilityRecent } from "@pe/host-contracts/agent";
import type { CapabilitySourceStatus } from "./capability-source-status.ts";

import { z } from "zod";

const ready = { state: "ready" } as const;
const unknown = (reason: string) => ({ state: "unknown", reason }) as const;
// A failed recents read retries after this long instead of the recents' own cadence.
const RECENTS_RETRY_MS = 30_000;
// Recents change when a person opens a file in Revit: minutes, not seconds.
const RECENTS_TTL_MS = 5 * 60_000;
// The catalog waits this long for them, then answers without; the read finishes for the next one.
const RECENTS_BUDGET_MS = 2_000;
type Recents = { recents: CapabilityRecent[]; status: CapabilitySourceStatus };

/** Revit's recent documents through the host's own SDK reading. A failure is a `sources` entry. */
export function recentsSource(read: () => Promise<unknown>): () => Promise<Recents> {
  let entry: { until: number; answer: Promise<Recents> } | undefined;
  return () => {
    if (!entry || Date.now() > entry.until) {
      const answer: Promise<Recents> = read()
        .then(decodeRecents)
        .then(
          (recents) => ({ recents, status: ready }),
          (error) => {
            if (entry?.answer === answer) entry.until = Date.now() + RECENTS_RETRY_MS;
            return { recents: [], status: unknown(`did not answer: ${message(error)}`) };
          },
        );
      entry = { until: Date.now() + RECENTS_TTL_MS, answer };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Recents>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({ recents: [], status: unknown(`still reading after ${RECENTS_BUDGET_MS} ms`) }),
        RECENTS_BUDGET_MS,
      );
    });
    return Promise.race([entry.answer, late]).finally(() => clearTimeout(timer));
  };
}

function decodeRecents(value: unknown): CapabilityRecent[] {
  // The SDK envelope; `result.recents` is absent when no Revit year has a recent list.
  const envelope = z.object({ result: z.object({ recents: z.unknown() }).optional() }).parse(value);
  return z.array(capabilityRecentSchema).parse(envelope.result?.recents ?? []);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
