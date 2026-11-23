import type { DetachedAction } from "@pe/agent-contracts";
import { createPeClient } from "@pe/agent-contracts/pe-api";
import { readPeError } from "@pe/host-contracts/pe-api";
import { contextFetch as fetch } from "@pe/runtime/context";
import {
  documentKeySchema,
  documentRefSchema,
  type ActionReceipt,
  type DocumentRef,
  type Touched,
} from "@pe/agent-contracts";
import { recoverAction } from "./action-client.ts";
import { runCapability, CANCEL_KEY, opWrites } from "./admission.ts";
import { Effect } from "effect";
import { resolveHostBaseUrl } from "./host-config.ts";
/** What a /call response says it actually ran against; headers absent means no Revit session. */
export type ResolvedTarget = {
  session: string | null;
  /** Exact native lifetime reported by the response. */
  openId?: string;
  documentKey?: string;
  nativeObservation?: { source: "native"; document: DocumentRef; requestId: string };
};
import {
  type HostOperationCostTier,
  type HostOperationDefinition,
  type HostOperationNeeds,
  type HostOperationRequestExample,
  type HostOperationVisibility,
} from "@pe/host-contracts/contracts";
import {
  HOST_RPC_SDK_SESSION_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HostCallError,
  type OpKey,
  type OpRequestOf,
  type OpResponseOf,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";

type HostRpcCallerOptions = HostSessionScope & {
  hostBaseUrl?: string;
  timeoutMs?: number;
  requestId?: string;
  /** Persist caller view identity before submitting a mutation; reads never invoke this. */
  beforeAdmission?: (id: string) => Promise<void>;
  /** Known host metadata or an injected catalog; skips the live /ops enrichment fetch. */
  catalogOverride?: readonly HostOperationDefinition[];
};

// --- runtime op catalog ---------------------------------------------------------
// The connected session's GET /ops is the only catalog; there is no compiled-in
// metadata. Cached briefly so per-call enrichment doesn't hit the bridge repeatedly.

type OpsCatalogEntry = HostOperationDefinition & {
  requestSchemaJson?: string;
  responseSchemaJson?: string;
};

const CATALOG_TTL_MS = 30_000;
const catalogCache = new Map<string, { at: number; catalog: OpsCatalog }>();

function schemaTitle(schemaJson: string | undefined): string | undefined {
  if (!schemaJson) return undefined;
  try {
    const parsed = JSON.parse(schemaJson) as { title?: unknown };
    return typeof parsed.title === "string" ? parsed.title : undefined;
  } catch (error) {
    console.warn("ts/packages/mcps/src/shared/host-rpc-caller.ts: fallback after failure", error);
    return undefined;
  }
}

/** `bridgeCatalogError` set means the session's native half did not answer; never cached. */
export type OpsCatalog = {
  ops: HostOperationDefinition[];
  bridgeSessionId?: string;
  bridgeCatalogError?: string;
};

async function loadCatalog(
  hostBaseUrl: string,
  scope: HostSessionScope & Pick<HostRpcCallerOptions, "timeoutMs">,
): Promise<OpsCatalog> {
  const base = trimTrailingSlash(hostBaseUrl);
  // A catalog describes one Revit process. Sharing it across selectors can make Pea discover an
  // operation in the dev session and then invoke it in another session where that contract does not exist.
  const cacheKey = `${base}\0${JSON.stringify(scope)}`;
  const cached = catalogCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.catalog;

  const headers: Record<string, string> = {};
  if (scope.documentKey) {
    headers[HOST_RPC_DOCUMENT_KEY_HEADER] = encodeURIComponent(scope.documentKey);
  } else {
    if (scope.bridgeSessionId) headers[HOST_RPC_BRIDGE_SESSION_HEADER] = scope.bridgeSessionId;
    if (scope.session) headers[HOST_RPC_SDK_SESSION_HEADER] = JSON.stringify(scope.session);
  }
  // A transport failure must NAME THE URL: a bare `fetch failed` with the host up was the
  // 2026-08-19/20 dead end — no port, no hint, indistinguishable from a wrong-lane resolution.
  const response = await fetch(`${base}/ops`, {
    headers,
    signal: AbortSignal.timeout(Math.max(scope.timeoutMs ?? 30_000, 1)),
  }).catch((error: unknown) => {
    throw new HostCallError(`host.ops.catalog: GET ${base}/ops failed: ${String(error)}`, 0, {
      operationKey: "host.ops.catalog",
      title: String(error),
      status: 0,
    });
  });
  if (!response.ok) {
    throw new HostCallError(
      `host.ops.catalog: GET ${base}/ops failed with ${response.status}`,
      response.status,
      { operationKey: "host.ops.catalog", status: response.status },
    );
  }
  const payload = (await response.json()) as {
    operations?: OpsCatalogEntry[];
    bridgeCatalogError?: string;
    bridgeSessionId?: string;
  };
  const ops = (payload.operations ?? []).map((entry) => ({
    ...entry,
    requestTypeName: entry.requestTypeName ?? schemaTitle(entry.requestSchemaJson),
    responseTypeName: entry.responseTypeName ?? schemaTitle(entry.responseSchemaJson),
  }));
  const catalog = {
    ops,
    bridgeSessionId: payload.bridgeSessionId,
    bridgeCatalogError: payload.bridgeCatalogError,
  };
  // A host-local-only answer under load is not the session's catalog; the next read asks again.
  if (!catalog.bridgeCatalogError) catalogCache.set(cacheKey, { at: Date.now(), catalog });
  return catalog;
}

type HostOperationVerbosity = "compact" | "hints" | "full";

/** The enrichment row a `/call` receipt carries; the ranked catalog lives in `findCapabilities`. */
type HostOperationSearchResult = {
  key: string;
  displayName: string;
  description: string;
  safety: string;
  costTier?: HostOperationCostTier;
  visibility?: HostOperationVisibility;
  safeDefaultRequestJson?: string | null;
  requestTypeName: string;
  responseTypeName: string;
  requestHint: string;
  bestRequestExample?: HostOperationRequestExample;
  usageHint: string;
  searchTerms?: readonly string[];
  needs?: HostOperationNeeds;
};

export type HostOperationCallResult =
  | {
      ok: true;
      key: string;
      elapsedMs: number;
      operation?: HostOperationSearchResult;
      /** The session and document the host actually resolved to (x-pe-resolved-* headers). */
      resolvedTarget?: ResolvedTarget;
      /** The capture the host kept for a `revit.context.view-image` answer (x-pe-capture-* headers). */
      capture?: { id: string; url: string };
      response: unknown;
      action?: ActionReceipt | DetachedAction;
      touched?: Touched[];
    }
  | {
      ok: false;
      key: string;
      elapsedMs: number;
      operation?: HostOperationSearchResult;
      status?: number;
      message: string;
      problem?: unknown;
      action?: ActionReceipt | DetachedAction;
      touched?: Touched[];
      resolvedTarget?: ResolvedTarget;
      bestRequestExample?: HostOperationRequestExample;
      nextSteps: readonly string[];
    };

export class HostRpcCaller {
  private readonly options: Required<Pick<HostRpcCallerOptions, "hostBaseUrl">> &
    HostRpcCallerOptions;

  constructor(options: HostRpcCallerOptions = {}) {
    this.options = {
      ...options,
      hostBaseUrl: options.hostBaseUrl ?? resolveHostBaseUrl(),
    };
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

  /** Enrichment lookup against the live catalog; undefined when the catalog is unreachable. */
  async getOperation(key: string): Promise<HostOperationDefinition | undefined> {
    const catalog = await this.catalog().catch((error) => {
      console.error("host-rpc-caller: asynchronous operation failed", error);
      return undefined;
    });
    return catalog?.ops.find((operation) => operation.key === key);
  }

  async callOperation(
    key: string,
    request?: unknown,
    verbosity: HostOperationVerbosity = "compact",
  ): Promise<HostOperationCallResult> {
    const recovered = this.options.requestId
      ? await recoverAction(
          this.options.requestId,
          key,
          (request ?? {}) as Record<string, unknown>,
          this.options.documentKey
            ? documentKeySchema.parse(this.options.documentKey)
            : this.options.bridgeSessionId && this.options.openDocumentId
              ? {
                  kind: "document",
                  ref: {
                    session: this.options.bridgeSessionId,
                    openId: this.options.openDocumentId,
                  },
                }
              : undefined,
          this.options.hostBaseUrl,
          this.options.timeoutMs ?? 30_000,
        )
      : undefined;
    const operation = recovered || key === CANCEL_KEY ? undefined : await this.getOperation(key);
    if (recovered || (operation && opWrites(operation))) {
      const started = Date.now();
      const action =
        recovered ??
        ((await runCapability(
          key,
          (request ?? {}) as Record<string, unknown>,
          {
            ...this.options,
            actionId: this.options.requestId,
            receipt: true,
          },
          { door: "command", mutates: true, needs: operation?.needs ?? "document" },
        )) as ActionReceipt | DetachedAction);
      const touched =
        "steps" in action
          ? action.steps.flatMap((step) =>
              step.transport === "bridge" && step.touched && step.touched.kind !== "none"
                ? [step.touched]
                : [],
            )
          : [];
      const facts = touched.length ? { touched } : {};
      return action.state === "succeeded"
        ? {
            ok: true,
            key,
            elapsedMs: Date.now() - started,
            response: action.result,
            action,
            ...facts,
          }
        : {
            ok: false,
            key,
            elapsedMs: Date.now() - started,
            message: `${action.id}: ${action.state}`,
            problem: action,
            action,
            ...facts,
            nextSteps: [
              "Read/recover the original receipt; do not submit a new ID for an uncertain effect.",
            ],
          };
    }
    // effect-edge: island, phase 5
    return Effect.runPromise(
      callHostRpcOperationEffect(this.options, key, operation, request, verbosity),
    );
  }

  /** The live catalog for this caller's session; a transport failure throws and names the URL. */
  catalog(): Promise<OpsCatalog> {
    if (this.options.catalogOverride)
      return Promise.resolve({ ops: [...this.options.catalogOverride] });
    return loadCatalog(this.options.hostBaseUrl, this.options);
  }
}

const callHostRpcOperationEffect = Effect.fnUntraced(function* (
  options: HostRpcCallerOptions,
  key: string,
  operation: HostOperationDefinition | undefined,
  request: unknown,
  verbosity: HostOperationVerbosity,
) {
  const startedAt = Date.now();
  const result = yield* Effect.result(callHostRpcEffect(key, request, options));
  if (result._tag === "Success") {
    return {
      ok: true,
      key,
      elapsedMs: Date.now() - startedAt,
      operation:
        operation && verbosity !== "compact" ? toSearchResult(operation, verbosity) : undefined,
      response: result.success.rawBody,
      resolvedTarget: result.success.resolvedTarget,
      capture: result.success.capture,
    } satisfies HostOperationCallResult;
  }

  const error = result.failure;
  const searchResult = operation ? toSearchResult(operation, "full") : undefined;
  return {
    ok: false,
    key,
    elapsedMs: Date.now() - startedAt,
    operation: searchResult,
    status: error instanceof HostCallError ? error.status : undefined,
    message: error instanceof Error ? error.message : String(error),
    problem: error instanceof HostCallError ? error.problem : undefined,
    resolvedTarget:
      error instanceof HostCallError
        ? parseResolvedTarget(error.problem?.resolvedTarget)
        : undefined,
    bestRequestExample: operation?.requestExamples?.[0],
    nextSteps: createFailureNextSteps(operation, error),
  } satisfies HostOperationCallResult;
});

const callHostRpcEffect = Effect.fnUntraced(function* (
  key: string,
  request: unknown,
  options: HostRpcCallerOptions,
) {
  const started = performance.now();
  const call = yield* runHostRpcEffect(key, request, options);
  return {
    status: 200,
    elapsedMs: Math.round(performance.now() - started),
    rawBody: call.body,
    resolvedTarget: call.resolvedTarget,
    capture: call.capture,
  };
});

/** Every /call response names the target it ran against; absent headers mean no Revit session. */
function readResolvedTarget(response: Response): ResolvedTarget | undefined {
  const session = response.headers.get("x-pe-resolved-session");
  const openId = response.headers.get("x-pe-resolved-open-id");
  const documentKey = response.headers.get("x-pe-resolved-document-key");
  const requestId = response.headers.get("x-pe-native-request-id");
  let nativeObservation: ResolvedTarget["nativeObservation"];
  if (session && openId && requestId?.trim()) {
    try {
      const ref = documentRefSchema.safeParse({ session, openId: decodeURIComponent(openId) });
      if (ref.success) nativeObservation = { source: "native", document: ref.data, requestId };
    } catch (error) {
      console.warn("ts/packages/mcps/src/shared/host-rpc-caller.ts: fallback after failure", error);
      // Malformed provenance leaves the read visible but unavailable for native actions.
    }
  }
  return session
    ? {
        session,
        ...(openId ? { openId: decodeURIComponent(openId) } : {}),
        ...(documentKey ? { documentKey: decodeURIComponent(documentKey) } : {}),
        ...(nativeObservation ? { nativeObservation } : {}),
      }
    : undefined;
}

function readCapture(response: Response): { id: string; url: string } | undefined {
  const id = response.headers.get("x-pe-capture-id");
  const url = response.headers.get("x-pe-capture-url");
  return id && url ? { id, url } : undefined;
}

// Plain POST /call — unknown keys pass through so runtime-registered Revit ops
// are callable without a package rebuild; the host/Revit side owns validation.
export const runHostRpcEffect = Effect.fnUntraced(function* (
  key: string,
  request: unknown,
  options: HostRpcCallerOptions,
) {
  const base = trimTrailingSlash(options.hostBaseUrl ?? resolveHostBaseUrl());
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (options.requestId) headers["x-pe-action-id"] = options.requestId;
      if (options.documentKey) {
        headers[HOST_RPC_DOCUMENT_KEY_HEADER] = encodeURIComponent(options.documentKey);
      } else {
        if (options.session) headers[HOST_RPC_SDK_SESSION_HEADER] = JSON.stringify(options.session);
        if (options.bridgeSessionId)
          headers[HOST_RPC_BRIDGE_SESSION_HEADER] = options.bridgeSessionId;
        if (options.openDocumentId) headers[HOST_RPC_DOCUMENT_HEADER] = options.openDocumentId;
      }
      const response = await createPeClient(base, fetch).response(
        "operation.call",
        { body: { key, request } },
        {
          headers,
          signal:
            options.timeoutMs == null
              ? signal
              : AbortSignal.any([signal, AbortSignal.timeout(Math.max(options.timeoutMs, 1))]),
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
      return {
        body: (await response.json()) as unknown,
        resolvedTarget: readResolvedTarget(response),
        capture: readCapture(response),
      };
    },
    catch: (error) =>
      error instanceof HostCallError
        ? error
        : // Same rule as the catalog fetch: a transport failure names the URL it tried.
          new HostCallError(`${key}: POST ${base}/call failed: ${String(error)}`, 0, {
            operationKey: key,
            title: String(error),
            status: 0,
          }),
  });
});

function parseResolvedTarget(value: unknown): ResolvedTarget | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { session, openId } = value as Record<string, unknown>;
  return typeof session === "string" || session === null
    ? { session, ...(typeof openId === "string" ? { openId } : {}) }
    : undefined;
}

function trimTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function toSearchResult(
  operation: HostOperationDefinition,
  verbosity: HostOperationVerbosity,
): HostOperationSearchResult {
  const requestHint = createRequestHint(operation);
  const result = {
    key: operation.key,
    displayName: operation.displayName ?? operation.key,
    description: operation.description ?? operation.key,
    safety: [operation.needs === "nothing" ? undefined : operation.needs, operation.costTier]
      .filter((value) => value != null)
      .join(", "),
    costTier: operation.costTier,
    visibility: operation.visibility,
    safeDefaultRequestJson: operation.safeDefaultRequestJson,
    requestTypeName: operation.requestTypeName ?? "unknown",
    responseTypeName: operation.responseTypeName ?? "unknown",
    requestHint,
    bestRequestExample: operation.requestExamples?.[0],
    usageHint:
      operation.requestTypeName === "NoRequest"
        ? `pe_do key=op:${operation.key}`
        : `pe_do key=op:${operation.key} input=${requestHint}`,
  } satisfies HostOperationSearchResult;

  if (verbosity === "compact") return result;
  return {
    ...result,
    searchTerms: operation.searchTerms ?? [],
    needs: operation.needs,
  };
}

function createRequestHint(operation: HostOperationDefinition): string {
  if (operation.requestTypeName === "NoRequest") return "omit request";
  const example = operation.requestExamples?.[0];
  if (example) return `${operation.requestTypeName ?? "request object"}; example '${example.name}'`;
  if (operation.safeDefaultRequestJson)
    return `${operation.requestTypeName ?? "request object"}; safe default ${operation.safeDefaultRequestJson}`;
  return `${operation.requestTypeName ?? "request object"} JSON object`;
}

function createFailureNextSteps(
  operation: HostOperationDefinition | undefined,
  error: unknown,
): string[] {
  if (operation == null) return ["Use pe_find to verify the operation key."];
  if (error instanceof HostCallError && error.status === 400)
    return [`Check the JSON request against ${createRequestHint(operation)}.`];
  return [
    "Check pe_find with no query for bridge/session connectivity, then retry with a bounded request.",
  ];
}
