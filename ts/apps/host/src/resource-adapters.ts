import type { CacheReadings } from "@pe/host-internal/sqlite";
import { observeWorkReceipts } from "./work-receipt-feed.ts";
import { invocationContext, hostFetch as fetch } from "@pe/runtime/context";
import {
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/contracts";
import { hostOwnership } from "./host-ownership.ts";
import { peRouteUrl } from "@pe/host-contracts/agent/pe-api";
import { Effect } from "effect";
import {
  discoveryMachine,
  documentKeySchema,
  type DocumentKey,
  readingKey,
  actionStatusSchema,
  receiptsForWork,
  type ReadingFrame,
  type ReadingRequest,
} from "@pe/host-contracts/agent";
import { commandTool } from "@pe/product-catalog/actions";
import {
  Demand,
  type DemandValue,
  type RouteWorkspace,
  type WorkCarriage,
  type WorkReadContext,
} from "@pe/runtime";

export type ResourceObserver = (
  request: ReadingRequest,
  publish: (frame: ReadingFrame, carriage?: WorkCarriage) => void,
  after?: number,
  httpRequest?: Request,
) => () => void;

export const resourceSnapshot = (key: string, result: DemandValue<unknown>): ReadingFrame =>
  "error" in result
    ? { kind: "failure", key, error: result.error }
    : { kind: "snapshot", key, value: result.value };

export function observeResources(
  workspace: RouteWorkspace,
  fallback?: ResourceObserver,
  work?: WorkReadContext,
): ResourceObserver {
  return (request, publish, after, httpRequest) => {
    const key = readingKey(request);
    const accept = (value: DemandValue<unknown>, carriage?: WorkCarriage) =>
      publish(resourceSnapshot(key, value), carriage);
    if (request.kind === "work")
      return workspace.observe(request, request.route, accept, false, false, work);
    if (request.kind === "work-acks")
      return workspace.observeAccepted(
        request.work,
        (ack) => publish({ kind: "event", key, value: ack }),
        (error) =>
          publish({
            kind: "failure",
            key,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    if (fallback) return fallback(request, publish, after, httpRequest);
    publish({ kind: "failure", key, error: `Resource '${request.kind}' is unavailable` });
    return () => {};
  };
}

/** One-shot JSON read over a ResourceObserver: grabs the first snapshot/failure and releases immediately. */
export function readOneShotResource(
  observe: ResourceObserver,
  request: ReadingRequest,
  signal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<{ ok: true; value: unknown; changed?: boolean } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let release = () => {};
    const finish = (
      result: { ok: true; value: unknown; changed?: boolean } | { ok: false; error: string },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try {
        release();
      } catch {
        // Ignore cleanup errors after settlement.
      }
      resolve(result);
    };
    const onAbort = () => finish({ ok: false, error: "Reading aborted" });
    const timer = setTimeout(() => finish({ ok: false, error: "Reading timed out" }), timeoutMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      release = observe(request, (frame) => {
        if (frame.kind === "snapshot")
          finish({
            ok: true,
            value: frame.value,
            ...(frame.changed === undefined ? {} : { changed: frame.changed }),
          });
        else if (frame.kind === "failure") finish({ ok: false, error: frame.error });
      });
      if (settled) release();
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
}
import type { BridgeError, RevitBridge } from "@pe/host-internal/bridge";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import type { ActionJournal } from "./action-journal.ts";
import { observeSdkReading } from "./session-route.ts";
import { sdkSession, SdkSession } from "./sdk-session.ts";
import type { DocumentMarks, MarkFrame } from "./document-marks.ts";
import type { MachineOwnerPromise } from "./machine.ts";
import {
  canonicalRetained,
  retainedReadings,
  retainedRequest,
  retainedScope,
} from "@pe/host-internal/sqlite";

/**
 * The host's own HTTP surface, read by the host on the host's clock. A one-shot Reading gets one
 * snapshot; `host-status` polls again 5s after each read settles.
 */
type HttpReadKind = "host-status" | "capabilities" | "ops-catalog" | "schedule-reading";
type HttpRead = {
  [K in HttpReadKind]: (
    request: Extract<ReadingRequest, { kind: K }>,
  ) => readonly [string, RequestInit?];
};
const HTTP_READ: HttpRead = {
  "host-status": () => ["/host/status"],
  capabilities: (r: { doc?: string; session?: string }) => [
    peRouteUrl("capabilities.find", { query: { target: r.doc, session: r.session } }),
  ],
  "ops-catalog": (r: { session?: string; document?: string }) => [
    `/ops${r.session ? `?session=${encodeURIComponent(r.session)}` : ""}`,
    r.document
      ? { headers: { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(r.document) } }
      : undefined,
  ],
  "schedule-reading": (r: { subject: string; id?: string; target?: unknown }) => [
    "/schedules/readings",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        key: `schedule.grid.${r.subject}`,
        input:
          r.subject === "work" || r.subject === "history"
            ? { workspaceId: r.id }
            : r.subject === "saved"
              ? { id: r.id }
              : {},
        target: r.target,
      }),
    },
  ],
};

const HOST_STATUS_POLL_MS = 5_000;

/** The document a Reading is bound to, or null when it is not one document's Reading. */
const documentOf = (request: { kind: string } & Record<string, unknown>): DocumentKey | null =>
  request.kind === "schedule-reading" || request.kind === "families-matrix"
    ? ((request.target as DocumentKey | undefined) ?? null)
    : request.kind === "family-readings"
      ? ((request.work as { target?: DocumentKey }).target ?? null)
      : null;

/**
 * When the observation in a served value was taken, on the host's clock. A stored capture served
 * again is still the read it was: the mark compares against this, never against the serve.
 */
const takenIn = (value: unknown): number | null => {
  const record = value as
    | {
        doc?: { takenAt?: unknown } | null;
        capturedAt?: unknown;
        takenAt?: unknown;
        snapshot?: { takenAt?: unknown };
        reading?: { observedAt?: unknown };
      }
    | null
    | undefined;
  // A Work slice (`{ doc, revision }`) rests on the Reading its doc says it was staged over.
  const iso =
    record?.doc?.takenAt ??
    record?.capturedAt ??
    record?.snapshot?.takenAt ??
    record?.reading?.observedAt ??
    record?.takenAt;
  const at = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(at) ? null : at;
};

/** The document a served value says it was read from. */
const documentIn = (value: unknown): DocumentKey | null =>
  documentKeySchema.safeParse((value as { target?: unknown } | null)?.target).data ?? null;

/**
 * A document-bound Reading compares captured marks with its source time before publication.
 * Later changes retain that comparison time over the same value; historical frames never compare
 * against today's clock. No consumer compares clocks. Work uses this same envelope boundary.
 */
export const markReadings =
  (
    marks: DocumentMarks,
    readFrame: (
      ref: DocumentKey | null,
      key: string,
      at?: number,
      carriage?: WorkCarriage,
      update?: boolean,
    ) => Promise<MarkFrame | null>,
  ) =>
  (observe: ResourceObserver): ResourceObserver =>
  (request, publish, after) => {
    let bound = documentOf(request as never);
    let latest: (ReadingFrame & { kind: "snapshot" }) | null = null;
    let servedAt: number | undefined;
    let latestCarriage: WorkCarriage | undefined;
    let emittedChanged: boolean | undefined;
    let closed = false,
      queued = 0;
    let tail = Promise.resolve();
    let release = () => {};
    let unwatch = () => {};
    const end = () => {
      closed = true;
      const stopSource = release,
        stopMarks = unwatch;
      release = unwatch = () => {};
      stopSource();
      stopMarks();
    };
    const fail = (error: unknown) => {
      if (closed) return;
      const failure = error as { problem?: string; message?: string };
      publish({
        kind: "failure",
        key: readingKey(request),
        error: failure.message ?? String(error),
        failure: {
          kind: "failed",
          code: failure.problem ?? "ReadingFrameFailed",
          message: failure.message ?? String(error),
        },
      });
      end();
    };
    const enqueue = (frame: ReadingFrame, update = false, carriage?: WorkCarriage) => {
      if (closed) return;
      if (!update && frame.kind === "snapshot") {
        latest = frame;
        latestCarriage = carriage;
      }
      if (++queued > 64)
        return fail({
          problem: "ReadingFrameBacklog",
          message: "Mark-frame capture backlog exceeded its bound",
        });
      tail = tail
        .then(async () => {
          if (closed) return;
          if (frame.kind !== "snapshot") {
            publish(frame);
            return;
          }
          bound ??= documentIn(frame.value);
          const consumed = await readFrame(
            bound,
            readingKey(request),
            update ? servedAt : (takenIn(frame.value) ?? undefined),
            carriage,
            update,
          );
          if (closed) return;
          if (!consumed) {
            publish(frame);
            return;
          }
          if (!update) servedAt = consumed.servedAt;
          const changed =
            (consumed.marks.observedSince ?? 0) > consumed.servedAt ||
            (consumed.marks.changedAt ?? 0) > consumed.servedAt;
          if (update && changed === emittedChanged) return;
          emittedChanged = changed;
          publish({ ...frame, changed });
        })
        .catch(fail)
        .finally(() => {
          queued--;
        });
    };
    unwatch = marks.subscribe(() => {
      if (latest && bound) enqueue(latest, true, latestCarriage);
    });
    try {
      release = observe(request, (frame, carriage) => enqueue(frame, false, carriage), after);
    } catch (error) {
      fail(error);
    }
    if (closed) end();
    return end;
  };
/** Typed adapters into existing owners. No calls, mutations, or transport-owned revisions. */
export function hostResourceObserver(
  bridge?: RevitBridge["Service"],
  journal?: () => ActionJournal,
  captures: () => CacheReadings = () => {
    throw Error("Captures are unavailable: pass the host's CaptureStore.");
  },
  origin: string | (() => string) = "http://127.0.0.1",
  // Resolved at the call, not at the build: one observer outlives any one `fetch` binding.
  read: (url: URL, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
  machine?: Pick<MachineOwnerPromise, "observe" | "current">,
  resolveSession: (
    bridge: RevitBridge["Service"],
    scope: HostSessionScope,
  ) => Effect.Effect<{ sessionId: string }, BridgeError> = sdkSession,
  /** The capability catalog's landed-refresh signal: a held `capabilities` Reading reads again. */
  catalogChanged: (notify: () => void, scope: HostSessionScope) => () => void = () => () => {},
): ResourceObserver {
  return (request, publish) => {
    const headers = invocationContext()?.headers;
    const key = readingKey(request);
    const accept = (result: DemandValue<unknown>) => publish(resourceSnapshot(key, result));
    // Forwarded identity belongs to this observer. Demand owns its acquisition and timer.
    const observeHttp = (
      [path, init]: readonly [string, RequestInit?],
      periodMs?: number,
      project: (value: unknown, replyHeaders: Headers) => unknown = (value) => value,
      watch: (notify: () => void) => () => void = () => () => {},
    ) =>
      new Demand().observe(
        key,
        async (signal) => {
          const base = typeof origin === "function" ? origin() : origin;
          const response = await read(new URL(path, base), {
            ...init,
            headers: {
              ...headers,
              ...Object.fromEntries(new Headers(init?.headers)),
              [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
            },
            signal,
          });
          const value: unknown = await response.json().catch((error) => {
            console.error("resource-adapters: asynchronous operation failed", error);
            return null;
          });
          if (!response.ok)
            throw Error(
              (value as { error?: string } | null)?.error ?? `${path} failed (${response.status})`,
            );
          return project(value, response.headers);
        },
        watch,
        accept,
        periodMs,
      );
    return observe();

    function observe(): () => void {
      const retained = retainedRequest(request);
      if (retained) {
        const scope = retainedScope(retained);
        if (!bridge) {
          accept({ error: "No Revit bridge" });
          return () => {};
        }
        let live = true;
        let release = () => {};
        // effect-edge: island, phase 5
        void Effect.runPromise(
          // A retained document reading goes by its key; only a session reading names a session.
          scope.kind === "document"
            ? resolveSession(bridge, { documentKey: scope.document })
            : SdkSession.resolve(bridge, { id: scope.session }).pipe(
                Effect.flatMap((session) =>
                  resolveSession(bridge, { bridgeSessionId: session.sessionId }),
                ),
              ),
        ).then(
          (resolved) => {
            if (!live) return;
            const canonical = canonicalRetained(retained, resolved.sessionId);
            release = retainedReadings(bridge).observe(canonical, (value) => accept({ value }));
          },
          (error: unknown) => {
            if (live) accept({ error: String(error) });
          },
        );
        return () => {
          live = false;
          release();
        };
      }
      switch (request.kind) {
        case "machine":
          if (!machine) {
            accept({ error: "Machine owner is unavailable" });
            return () => {};
          }
          return machine.observe((value) => accept({ value: discoveryMachine(value) }));
        case "sdk":
          return observeSdkReading(
            request,
            () => {
              if (!machine) throw Error("Machine owner is unavailable");
              return machine.current();
            },
            accept,
            (notify) => (bridge ? bridge.subscribe(() => notify()) : () => {}),
          );
        case "capabilities": {
          const scope = { bridgeSessionId: request.session, documentKey: request.doc };
          if (request.changesOnly) {
            let revision = 0;
            const changed = () => accept({ value: ++revision });
            const release = catalogChanged(changed, scope);
            changed();
            return release;
          }
          return observeHttp(HTTP_READ.capabilities(request), undefined, undefined, (notify) =>
            catalogChanged(notify, scope),
          );
        }
        case "host-status":
          return observeHttp(HTTP_READ[request.kind](request), HOST_STATUS_POLL_MS);
        case "ops-catalog":
          return observeHttp(HTTP_READ[request.kind](request));
        case "schedule-reading":
          return observeHttp(HTTP_READ[request.kind](request));
        case "receipts":
          if (!journal) throw Error("Receipt readings require ActionJournalService.");
          if (request.scope)
            return observeWorkReceipts(journal(), request.scope, (value) => accept({ value }));
          return journal().observe(request.target, request.id, (result) => {
            if ("error" in result) return accept(result);
            let rows = request.work ? receiptsForWork(result.value, request.work) : result.value;
            if (request.tool)
              rows = rows.filter((row) => commandTool(row.key)?.name === request.tool);
            accept(
              (request.id || request.work) && request.detail !== "status"
                ? { value: rows }
                : { value: actionStatusSchema.array().parse(rows) },
            );
          });
        case "families-reading":
          return captures().observeFamilies(request.work, accept);
        case "families-matrix":
          return captures().observeFamiliesMatrix(request.target, request.filter, accept);
        case "family-readings": {
          const owner = captures();
          return owner.observeFamily(request.work, accept);
        }
        // A LiveDocument key's value names its document, which binds the mark (`documentIn`).
        case "field-options": {
          const { target, key: domain, context } = request;
          // The ordinary operation door owns admission and recording, including replay misses.
          return observeHttp(
            [
              peRouteUrl("operation.call", {}),
              {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(target),
                },
                body: JSON.stringify({
                  key: "revit.catalog.field-options",
                  request: { key: domain, context },
                }),
              },
            ],
            undefined,
            (value, headers) => {
              const { descriptor } = value as { descriptor: { requiredRuntimeMode: string } };
              const resolved = headers?.get("x-pe-resolved-document-key");
              const observed = documentKeySchema.safeParse(
                resolved ? decodeURIComponent(resolved) : undefined,
              );
              return descriptor.requiredRuntimeMode === "LiveDocument" && observed.success
                ? { ...(value as object), target: observed.data }
                : value;
            },
          );
        }
        case "world": {
          const release = bridge
            ? bridge.subscribe((event) =>
                publish({
                  kind: "event",
                  key,
                  value: { ...event, atMs: Date.now() },
                }),
              )
            : () => {};
          // Acquire the event tap even when the world is quiet; a gap alone cannot acquire it.
          accept({ value: null });
          return release;
        }
        default:
          accept({ error: `Host does not own '${request.kind}'` });
          return () => {};
      }
    }
  };
}
