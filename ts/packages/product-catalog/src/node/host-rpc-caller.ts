import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { readPeError } from "@pe/host-contracts/pe-api";
import { contextFetch as fetch } from "@pe/runtime/context";
import { documentActTargetSchema, type DocumentActTarget } from "@pe/host-contracts/agent";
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
export type ResolvedTarget = {
  session: string | null;
  documentKey?: string;
  /** The exact lifetime the native reply confirmed: the key with its full fence. */
  nativeObservation?: { source: "native"; document: DocumentActTarget; requestId: string };
};

type HostRpcCallerOptions = HostSessionScope & {
  hostBaseUrl?: string;
  timeoutMs?: number;
  requestId?: string;
};

export type HostOperationCallResult =
  | {
      ok: true;
      key: string;
      elapsedMs: number;
      resolvedTarget?: ResolvedTarget;
      capture?: { id: string; url: string };
      response: unknown;
    }
  | {
      ok: false;
      key: string;
      elapsedMs: number;
      status?: number;
      message: string;
      problem?: unknown;
      resolvedTarget?: ResolvedTarget;
      nextSteps: readonly string[];
    };

/** Read-only HTTP caller over `POST /call`. Mutations belong to Host Do (`capabilities.act`). */
export class HostRpcCaller {
  private readonly options: Required<Pick<HostRpcCallerOptions, "hostBaseUrl">> &
    HostRpcCallerOptions;

  constructor(options: HostRpcCallerOptions = {}) {
    this.options = { ...options, hostBaseUrl: options.hostBaseUrl ?? resolveHostBaseUrl() };
  }

  /** The host this caller resolved — disclosable BEFORE a request, not only in a failure. */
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
    const startedAt = Date.now();
    const base = this.options.hostBaseUrl.replace(/\/$/, "");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.options.requestId) headers["x-pe-action-id"] = this.options.requestId;
    if (this.options.documentKey) {
      headers[HOST_RPC_DOCUMENT_KEY_HEADER] = encodeURIComponent(this.options.documentKey);
      if (this.options.documentFence)
        headers["x-pe-document-fence"] = encodeURIComponent(
          JSON.stringify(this.options.documentFence),
        );
    } else if (this.options.session) {
      headers[HOST_RPC_SDK_SESSION_HEADER] = JSON.stringify(this.options.session);
    }
    if (this.options.bridgeSessionId)
      headers[HOST_RPC_BRIDGE_SESSION_HEADER] = this.options.bridgeSessionId;
    try {
      const response = await createPeClient(base, fetch).response(
        "operation.call",
        { body: { key, request } },
        {
          headers,
          ...(this.options.timeoutMs != null
            ? { signal: AbortSignal.timeout(Math.max(this.options.timeoutMs, 1)) }
            : {}),
        },
      );
      if (!response.ok) {
        const failure = await readPeError(response);
        const problem = failure.details as { kind?: string; [key: string]: unknown } | undefined;
        throw new HostCallError(`${key}: ${failure.message}`, response.status, {
          ...problem,
          kind: problem?.kind,
          operationKey: key,
          title: failure.message,
          status: response.status,
        });
      }
      const captureId = response.headers.get("x-pe-capture-id");
      const captureUrl = response.headers.get("x-pe-capture-url");
      return {
        ok: true,
        key,
        elapsedMs: Date.now() - startedAt,
        response: (await response.json()) as unknown,
        resolvedTarget: readResolvedTarget(response),
        capture: captureId && captureUrl ? { id: captureId, url: captureUrl } : undefined,
      };
    } catch (raw) {
      const error =
        raw instanceof HostCallError
          ? raw
          : new HostCallError(`${key}: POST ${base}/call failed: ${String(raw)}`, 0, {
              operationKey: key,
              title: String(raw),
              status: 0,
            });
      return {
        ok: false,
        key,
        elapsedMs: Date.now() - startedAt,
        status: error.status,
        message: error.message,
        problem: error.problem,
        resolvedTarget: parseResolvedTarget(error.problem?.resolvedTarget),
        nextSteps: [
          "Check pe_find with no query for bridge/session connectivity, then retry with a bounded request.",
        ],
      };
    }
  }
}

/** Every /call response names the target it ran against; absent headers mean no Revit session. */
function readResolvedTarget(response: Response): ResolvedTarget | undefined {
  const session = response.headers.get("x-pe-resolved-session");
  if (!session) return undefined;
  const fence = response.headers.get("x-pe-resolved-fence");
  const documentKey = response.headers.get("x-pe-resolved-document-key");
  const requestId = response.headers.get("x-pe-native-request-id");
  let nativeObservation: ResolvedTarget["nativeObservation"];
  if (documentKey && fence && requestId?.trim()) {
    try {
      const act = documentActTargetSchema.safeParse({
        key: decodeURIComponent(documentKey),
        fence: JSON.parse(decodeURIComponent(fence)),
      });
      if (act.success) nativeObservation = { source: "native", document: act.data, requestId };
    } catch (error) {
      console.warn(
        "ts/packages/product-catalog/src/node/host-rpc-caller.ts: fallback after failure",
        error,
      );
    }
  }
  return {
    session,
    ...(documentKey ? { documentKey: decodeURIComponent(documentKey) } : {}),
    ...(nativeObservation ? { nativeObservation } : {}),
  };
}

function parseResolvedTarget(value: unknown): ResolvedTarget | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { session, documentKey } = value as Record<string, unknown>;
  return typeof session === "string" || session === null
    ? { session, ...(typeof documentKey === "string" ? { documentKey } : {}) }
    : undefined;
}
