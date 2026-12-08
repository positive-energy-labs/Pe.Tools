import { browserAddress } from "#/route/address-transport";
import { createPeClient } from "@pe/agent-contracts/pe-api";
import { readPeError } from "@pe/host-contracts/pe-api";
import { hostFetch } from "@pe/web-kernel/host/runtime";
import {
  HOST_RPC_SDK_SESSION_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_ORIGIN_HEADER,
  HostCallError,
  type HostSessionScope,
  type OpCallArgs,
  type OpKey,
  type OpResponseOf,
} from "@pe/host-contracts/operation-types";
export type HostCallOptions = HostSessionScope & { signal?: AbortSignal; baseURL?: string };

/**
 * The typed client: POST { key, request } as JSON, keys constrained to the
 * checked-in typegen output + TS-only ops. Errors arrive as problem-JSON with
 * a real HTTP status.
 */
export async function callHostRpc<K extends OpKey>(
  key: K,
  ...args: OpCallArgs<K, HostCallOptions>
): Promise<OpResponseOf<K>> {
  return callHostOp(key, ...args);
}

/** The same call for a key known only at run time (One Find's `runOp`); the caller types the result. */
export async function callHostOp(key: string, request?: unknown, options?: HostCallOptions) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options?.session) headers[HOST_RPC_SDK_SESSION_HEADER] = JSON.stringify(options.session);
  if (options?.bridgeSessionId) headers[HOST_RPC_BRIDGE_SESSION_HEADER] = options.bridgeSessionId;
  if (options?.documentKey)
    headers[HOST_RPC_DOCUMENT_KEY_HEADER] = encodeURIComponent(options.documentKey);
  // queue-provenance §1: `web:<route>` — the current path is the route id at call time.
  headers[HOST_RPC_ORIGIN_HEADER] = `web:${browserAddress().pathname}`;

  const response = await createPeClient(options?.baseURL, hostFetch).response(
    "operation.call",
    { body: { key, request } },
    {
      headers,
      signal: options?.signal,
    },
  );
  if (!response.ok) {
    const failure = await readPeError(response);
    const problem = failure.details as
      | { kind?: string; message?: string; status?: number }
      | undefined;
    throw new HostCallError(`${key}: ${failure.message}`, response.status, {
      ...(Array.isArray(failure.details) ? { issues: failure.details } : problem),
      kind: problem?.kind,
      operationKey: key,
      title: failure.message,
      status: response.status,
    });
  }
  const result = await response.json();
  const captureUrl = response.headers.get("x-pe-capture-url");
  if (captureUrl && result && typeof result === "object")
    Object.assign(result, { captureUrl, captureId: response.headers.get("x-pe-capture-id") });
  return result;
}
