import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { readPeError } from "@pe/host-contracts/pe-api";
import { contextFetch as fetch } from "@pe/runtime/context";
import { resolveHostBaseUrl } from "@pe/product-catalog/node/host-config";
import {
  HOST_RPC_SDK_SESSION_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HostCallError,
  type OpKey,
  type OpRequestOf,
  type OpResponseOf,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";

/** What a /call response says it actually ran against; headers absent means no Revit session. */
export type ResolvedTarget = { session: string | null; documentKey?: string };

type HostRpcCallerOptions = HostSessionScope & {
  hostBaseUrl?: string;
  timeoutMs?: number;
  requestId?: string;
};

export type HostOperationCallResult =
  | { ok: true; key: string; capture?: { id: string; url: string }; response: unknown }
  | { ok: false; key: string; status?: number; message: string; problem?: unknown };

/** Read-only HTTP caller over `POST /call`. Mutations belong to Host Do (`capabilities.act`). */
export class HostRpcCaller {
  private readonly options: Required<Pick<HostRpcCallerOptions, "hostBaseUrl">> &
    HostRpcCallerOptions;
  constructor(options: HostRpcCallerOptions = {}) {
    this.options = { ...options, hostBaseUrl: options.hostBaseUrl ?? resolveHostBaseUrl() };
  }
  get hostBaseUrl(): string {
    return this.options.hostBaseUrl;
  }
  async call<K extends OpKey>(key: K, request?: OpRequestOf<K>): Promise<OpResponseOf<K>> {
    const r = await this.callOperation(key, request);
    if (!r.ok) throw new HostCallError(r.message, r.status ?? 409, r.problem as never);
    return r.response as OpResponseOf<K>;
  }
  async callOperation(key: string, request?: unknown): Promise<HostOperationCallResult> {
    const o = this.options;
    const base = o.hostBaseUrl.replace(/\/$/, "");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(o.requestId && { "x-pe-action-id": o.requestId }),
      ...(o.bridgeSessionId && { [HOST_RPC_BRIDGE_SESSION_HEADER]: o.bridgeSessionId }),
      ...(o.documentKey
        ? {
            [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(o.documentKey),
            ...(o.documentFence && {
              "x-pe-document-fence": encodeURIComponent(JSON.stringify(o.documentFence)),
            }),
          }
        : o.session
          ? { [HOST_RPC_SDK_SESSION_HEADER]: JSON.stringify(o.session) }
          : {}),
    };
    try {
      const res = await createPeClient(base, fetch).response(
        "operation.call",
        { body: { key, request } },
        {
          headers,
          ...(o.timeoutMs != null && { signal: AbortSignal.timeout(Math.max(o.timeoutMs, 1)) }),
        },
      );
      if (!res.ok) {
        const f = await readPeError(res);
        const problem = {
          ...(f.details as Record<string, unknown> | undefined),
          operationKey: key,
          title: f.message,
          status: res.status,
        };
        return { ok: false, key, status: res.status, message: `${key}: ${f.message}`, problem };
      }
      const id = res.headers.get("x-pe-capture-id");
      const url = res.headers.get("x-pe-capture-url");
      return {
        ok: true,
        key,
        response: await res.json(),
        capture: id && url ? { id, url } : undefined,
      };
    } catch (raw) {
      return {
        ok: false,
        key,
        status: 0,
        message: `${key}: POST ${base}/call failed: ${String(raw)}`,
        problem: { operationKey: key, title: String(raw), status: 0 },
      };
    }
  }
}
