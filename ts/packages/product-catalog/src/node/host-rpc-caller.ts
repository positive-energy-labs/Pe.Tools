import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { readPeError } from "@pe/host-contracts/pe-api";
import { contextFetch as fetch } from "@pe/runtime/context";
import { resolveHostBaseUrl } from "./host-config.ts";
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
    const result = await this.callOperation(key, request);
    if (!result.ok)
      throw new HostCallError(result.message, result.status ?? 409, result.problem as never);
    return result.response as OpResponseOf<K>;
  }

  async callOperation(key: string, request?: unknown): Promise<HostOperationCallResult> {
    const base = this.options.hostBaseUrl.replace(/\/$/, "");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(this.options.requestId && { "x-pe-action-id": this.options.requestId }),
      ...(this.options.bridgeSessionId && {
        [HOST_RPC_BRIDGE_SESSION_HEADER]: this.options.bridgeSessionId,
      }),
      ...(this.options.documentKey
        ? {
            [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(this.options.documentKey),
            ...(this.options.documentFence && {
              "x-pe-document-fence": encodeURIComponent(JSON.stringify(this.options.documentFence)),
            }),
          }
        : this.options.session
          ? { [HOST_RPC_SDK_SESSION_HEADER]: JSON.stringify(this.options.session) }
          : {}),
    };
    try {
      const response = await createPeClient(base, fetch).response(
        "operation.call",
        { body: { key, request } },
        {
          headers,
          ...(this.options.timeoutMs != null && {
            signal: AbortSignal.timeout(Math.max(this.options.timeoutMs, 1)),
          }),
        },
      );
      if (!response.ok) {
        const failure = await readPeError(response);
        const problem = failure.details as Record<string, unknown> | undefined;
        throw new HostCallError(`${key}: ${failure.message}`, response.status, {
          ...problem,
          operationKey: key,
          title: failure.message,
          status: response.status,
        });
      }
      const id = response.headers.get("x-pe-capture-id");
      const url = response.headers.get("x-pe-capture-url");
      return {
        ok: true,
        key,
        response: (await response.json()) as unknown,
        capture: id && url ? { id, url } : undefined,
      };
    } catch (raw) {
      const status = raw instanceof HostCallError ? raw.status : 0;
      const message =
        raw instanceof HostCallError
          ? raw.message
          : `${key}: POST ${base}/call failed: ${String(raw)}`;
      const problem =
        raw instanceof HostCallError
          ? raw.problem
          : { operationKey: key, title: String(raw), status: 0 };
      return { ok: false, key, status, message, problem };
    }
  }
}
