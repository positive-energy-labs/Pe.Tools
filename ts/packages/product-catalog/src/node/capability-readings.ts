import {
  capabilityRecentSchema,
  type CapabilityRecent,
  type CapabilitySourceStatus,
} from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_SDK_SESSION_HEADER,
} from "@pe/host-contracts/operation-types";
import { contextFetch as fetch } from "@pe/runtime/context";
import { z } from "zod";

import { Schema } from "effect";

const decodeNativeCatalog = Schema.decodeUnknownSync(
  Schema.Struct({
    // Compiled metadata owns discovery text and contracts. The bridge only names available keys.
    operations: Schema.optionalKey(Schema.Array(Schema.Struct({ key: Schema.String }))),
    bridgeSessionId: Schema.optionalKey(Schema.String),
    bridgeCatalogError: Schema.optionalKey(Schema.String),
  }),
);
const ready = { state: "ready" } as const;
const unknown = (reason: string) => ({ state: "unknown", reason }) as const;
// SDK resolution allows 30 s before native catalog dispatch; host-only sources keep their 2 s budget.
const NATIVE_CATALOG_BUDGET_MS = 60_000;
// A failed recents read retries after this long instead of the recents' own cadence.
const RECENTS_RETRY_MS = 30_000;
// Recents change when a person opens a file in Revit: minutes, not seconds.
const RECENTS_TTL_MS = 5 * 60_000;
// The catalog waits this long for them, then answers without; the read finishes for the next one.
const RECENTS_BUDGET_MS = 2_000;
// The host relays `pe-revit doc list --recent` (about 1 s; it reads each file's saved year).
const RECENTS_READ_MS = 65_000;

type Recents = { recents: CapabilityRecent[]; status: CapabilitySourceStatus };

/** Revit's recent documents through the host's own SDK reading. A failure is a `sources` entry. */
export function recentsSource(base: string): () => Promise<Recents> {
  let entry: { until: number; answer: Promise<Recents> } | undefined;
  return () => {
    if (!entry || Date.now() > entry.until) {
      const answer: Promise<Recents> = fetchRecents(base).then(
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

async function fetchRecents(base: string): Promise<CapabilityRecent[]> {
  const response = await fetch(`${base}/instances/readings?read=recents`, {
    signal: AbortSignal.timeout(RECENTS_READ_MS),
  });
  if (!response.ok) throw new Error(`GET ${base}/instances/readings answered ${response.status}`);
  // The SDK envelope; `result.recents` is absent when no Revit year has a recent list.
  const envelope = z
    .object({ result: z.object({ recents: z.unknown() }).optional() })
    .parse(await response.json());
  return z.array(capabilityRecentSchema).parse(envelope.result?.recents ?? []);
}

export async function fetchOps(base: string, scope: HostSessionScope) {
  const headers: Record<string, string> = {};
  if (scope.bridgeSessionId) headers[HOST_RPC_BRIDGE_SESSION_HEADER] = scope.bridgeSessionId;
  if (scope.documentKey)
    headers[HOST_RPC_DOCUMENT_KEY_HEADER] = encodeURIComponent(scope.documentKey);
  if (scope.session) headers[HOST_RPC_SDK_SESSION_HEADER] = JSON.stringify(scope.session);
  const response = await fetch(`${base}/ops`, {
    headers,
    signal: AbortSignal.timeout(NATIVE_CATALOG_BUDGET_MS),
  });
  if (!response.ok) throw new Error(`GET ${base}/ops answered ${response.status}`);
  return decodeNativeCatalog(await response.json());
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
