import { credentialRegistry, reveal } from "@pe/host-contracts/credential-read";
import { randomUUID, createHash } from "node:crypto";
import { linkSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  HOST_RUNTIME_SERVICE_HEADER,
} from "@pe/host-contracts/contracts";
import { resolveLaneAndRoot, runtimeRoot } from "./runtime-owner.ts";
import { z } from "zod";
import { actionAdmissionSchema, capabilityActRequestSchema } from "@pe/host-contracts/agent";
import { read as readFile, stateKind, updateState } from "@pe/host-contracts/node/kinds";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import type {
  CliDoOutboxRecord,
  InvocationContext,
  InvocationRecord,
} from "./invocation-context.browser.ts";
export type {
  CliDoOutboxRecord,
  InvocationContext,
  RequestPrincipal,
  InvocationRecord,
} from "./invocation-context.browser.ts";

/**
 * How Node code reaches a Pe host (ADR 0072, P-009). There is no ambient per-request context: no
 * ambient async context, on any platform. Two transports exist, and the URL a caller holds picks one:
 *
 * - **Out of process** (the `pea` CLI, stdio MCP, a harness child): a plain HTTP call to the bound
 *   host carrying this process's own caller context (`HOST_CONTEXT_VARIABLE`, the terminal token).
 * - **In process** (an MCP tool the host itself runs): the host binds the request's verified
 *   identity to a private `http://<id>.pe.invalid` origin (`bindHostOrigin`) and hands the tool
 *   that origin as its base URL. A request to it never touches the network: it is handed to the
 *   bound handler (the host's `@pe/host-core` `InProcDoor`) under that identity. `.invalid` never
 *   resolves (RFC 6761), so a leaked origin fails closed rather than reaching another server.
 */

export const PE_AGENT_SHELL_VARIABLE = "PE_AGENT_SHELL";

/**
 * No ambient invocation context exists (P-009 deleted the in-host ambient async store); this always
 * answers `undefined`, like the browser variant. It stays only so both `./context` variants share
 * one API for `@pe/product-catalog`'s action client, which falls back to its own process maps.
 * Delete it with that last reader.
 */
export const invocationContext = (): InvocationContext | undefined => undefined;

/* ── In-process host origins ──────────────────────────────────────────────────────────────── */

const HOST_ORIGIN_SUFFIX = ".pe.invalid";
type HostOriginHandler = (request: Request) => Promise<Response>;
/** Bound origin → handler. An entry lives exactly as long as its binder holds it (one tool call). */
const hostOrigins = new Map<string, HostOriginHandler>();
/** Pending admissions of in-process callers: memory only, released with their origin. */
const hostOriginOutbox = new Map<string, Map<string, InvocationRecord>>();

export interface HostOrigin {
  /** `http://<id>.pe.invalid`: the base URL the bound caller passes to every Pe client. */
  readonly baseUrl: string;
  /** Unbinds the origin; a request to it afterwards rejects. Idempotent. */
  readonly release: () => void;
}

/**
 * Binds `handle` to a fresh private origin. Every `contextFetch` to that origin becomes
 * `handle(request)`, with the request's URL unchanged; the handler maps it onto its own door.
 */
export function bindHostOrigin(handle: HostOriginHandler): HostOrigin {
  const origin = `http://${randomUUID()}${HOST_ORIGIN_SUFFIX}`;
  hostOrigins.set(origin, handle);
  hostOriginOutbox.set(origin, new Map());
  return {
    baseUrl: origin,
    release: () => {
      hostOrigins.delete(origin);
      hostOriginOutbox.delete(origin);
    },
  };
}

/** The bound origin a host-slot string names, if any (action-client slots embed their base URL). */
const boundOutbox = (slot: string) => {
  for (const [origin, outbox] of hostOriginOutbox) if (slot.includes(origin)) return outbox;
  return undefined;
};

/* ── Out-of-process action outbox (CLI) ───────────────────────────────────────────────────── */

function terminalToken() {
  return credentialRegistry.read(
    "caller:terminal",
    () => process.env[HOST_CONTEXT_VARIABLE]?.trim() || undefined,
  );
}
function capturedContextHash() {
  return createHash("sha256")
    .update(process.env[HOST_CONTEXT_VARIABLE]?.trim() || "human")
    .digest("hex");
}
function outboxFile(slot: string) {
  // The caller's slot already includes the host base. A new root must find old pending intent.
  const hash = createHash("sha256").update(slot).digest("hex");
  return outboxKind.in(stateTree(runtimeRoot()), resolveLaneAndRoot().serviceName, hash);
}
const outboxSchema = z.looseObject({
  id: z.string(),
  admission: actionAdmissionSchema.optional(),
  sentAt: z.string().optional(),
  contextHash: z.string().optional(),
});
const outboxKind = stateKind({
  schema: outboxSchema,
  place: (_service: string, _hash: string) => "Pending action",
  segments: (service: string, hash: string) => [service, "invocation-outbox", `${hash}.json`],
});
const unlinkMissingOk = (path: string) => {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
};
const assertOutboxOwner = (id: string, contextHash: string | undefined) => {
  if (contextHash !== capturedContextHash())
    throw Error(
      `Unacknowledged action '${id}' belongs to a different or unproven captured caller context; its original bytes remain retained`,
    );
};
/** An outbox entry can be resumed only by the context that wrote it. */
export function readOutbox(slot: string): InvocationRecord | undefined {
  const bound = boundOutbox(slot);
  if (bound) return bound.get(slot);
  const read = readFile(outboxFile(slot));
  if (read.kind === "unavailable") throw read.error;
  if (read.kind === "missing") return undefined;
  const { contextHash, ...record } = read.value;
  if (record.admission) assertOutboxOwner(record.id, contextHash);
  return record;
}
export function writeOutbox(slot: string, value?: InvocationRecord): void {
  const bound = boundOutbox(slot);
  if (bound) {
    if (value) bound.set(slot, structuredClone(value));
    else bound.delete(slot);
    return;
  }
  const file = outboxFile(slot);
  // Clearing or acknowledging pending bytes cannot transfer their original causal authority.
  readOutbox(slot);
  if (!value) return unlinkMissingOk(file.path);
  updateState(file, () =>
    value.admission ? { ...value, contextHash: capturedContextHash() } : value,
  );
}

const doOutboxKind = stateKind({
  schema: z.object({
    actionId: z.string().min(1),
    firstSentAt: z.string().min(1),
    request: capabilityActRequestSchema,
    contextHash: z.string().min(1),
  }),
  place: (_service: string, _hash: string) => "Pending Do action",
  segments: (service: string, hash: string) => [service, "do-outbox", `${hash}.json`],
});
const doOutboxFile = (hostBaseUrl: string, actionId: string) =>
  doOutboxKind.in(
    stateTree(runtimeRoot()),
    resolveLaneAndRoot().serviceName,
    createHash("sha256")
      .update(JSON.stringify([hostBaseUrl.replace(/\/+$/, ""), actionId]))
      .digest("hex"),
  );
/** Reads a caller-bound CLI Do outbox record; fails closed if another context owns it. */
export function readDoOutbox(hostBaseUrl: string, actionId: string): CliDoOutboxRecord | undefined {
  if (hostOrigins.has(hostBaseUrl)) return undefined;
  const read = readFile(doOutboxFile(hostBaseUrl, actionId));
  if (read.kind === "unavailable") throw read.error;
  if (read.kind === "missing") return undefined;
  assertOutboxOwner(read.value.actionId, read.value.contextHash);
  return read.value;
}
/** Atomically reserves a caller-bound Do outbox slot (temp + hard-link `EEXIST`); never overwrites. */
export function claimDoOutbox(
  hostBaseUrl: string,
  actionId: string,
  value: Omit<CliDoOutboxRecord, "contextHash">,
): { readonly claimed: boolean; readonly record: CliDoOutboxRecord } {
  const record = { ...value, contextHash: capturedContextHash() };
  if (hostOrigins.has(hostBaseUrl)) return { claimed: true, record };
  const { path } = doOutboxFile(hostBaseUrl, actionId);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  try {
    for (let i = 0; i < 3; i++) {
      try {
        linkSync(tmp, path);
        return { claimed: true, record };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = readDoOutbox(hostBaseUrl, actionId);
        if (existing) return { claimed: false, record: existing };
      }
    }
    throw Error(`Action '${actionId}' outbox slot could not be claimed exclusively`);
  } finally {
    unlinkMissingOk(tmp);
  }
}
/** Clears a CLI Do outbox record ONLY when owner `contextHash` and `firstSentAt` still match. */
export function clearDoOutbox(hostBaseUrl: string, actionId: string, firstSentAt: string): void {
  if (
    !hostOrigins.has(hostBaseUrl) &&
    readDoOutbox(hostBaseUrl, actionId)?.firstSentAt === firstSentAt
  )
    unlinkMissingOk(doOutboxFile(hostBaseUrl, actionId).path);
}

/* ── The one fetch ────────────────────────────────────────────────────────────────────────── */

/**
 * A bound in-process origin goes to its handler; a loopback host call carries this process's
 * caller context and runtime owner; anything else (external docs, assets) is a plain fetch that
 * never receives operator identity.
 */
export const contextFetch: typeof fetch = (input, init) => {
  const address = input instanceof Request ? input.url : String(input);
  const url = URL.parse(address);
  const bound = url && hostOrigins.get(url.origin);
  if (bound) {
    try {
      return bound(new Request(input, init));
    } catch (error) {
      return Promise.reject(error);
    }
  }
  if (url?.hostname.endsWith(HOST_ORIGIN_SUFFIX))
    return Promise.reject(new TypeError(`The in-process host origin ${url.origin} is released.`));
  if (!url || url.hostname !== "127.0.0.1") return globalThis.fetch(input, init);
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  headers.set(HOST_RUNTIME_SERVICE_HEADER, resolveLaneAndRoot().serviceName);
  const token = terminalToken();
  if (token && !headers.has(HOST_CONTEXT_HEADER)) headers.set(HOST_CONTEXT_HEADER, reveal(token));
  return globalThis.fetch(input, { ...init, headers });
};

/** Whether a host call from here carries a caller context, and so may have a thread of its own. */
export const carriesCallerContext = (): boolean =>
  Boolean(process.env[HOST_CONTEXT_VARIABLE]?.trim());
