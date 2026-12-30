import { credentialRegistry, reveal } from "@pe/host-contracts/credential-read";
import { randomUUID, createHash } from "node:crypto";
import { unlinkSync } from "node:fs";

import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  HOST_RUNTIME_SERVICE_HEADER,
} from "@pe/host-contracts/contracts";
import { resolveLaneAndRoot, runtimeRoot } from "./runtime-owner.ts";
import { z } from "zod";
import { actionAdmissionSchema } from "@pe/host-contracts/agent";
import { read as readFile, stateKind, updateState } from "@pe/host-contracts/node/kinds";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import type { InvocationRecord } from "./invocation-context.browser.ts";
export type { InvocationRecord } from "./invocation-context.browser.ts";

const HOST_ORIGIN_SUFFIX = ".pe.invalid";
type HostOriginHandler = (request: Request) => Promise<Response>;
const hostOrigins = new Map<string, HostOriginHandler>();
const hostOriginOutbox = new Map<string, Map<string, InvocationRecord>>();

export interface HostOrigin {
  readonly baseUrl: string;
  readonly release: () => void;
}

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

const boundOutbox = (slot: string) => {
  for (const [origin, outbox] of hostOriginOutbox) if (slot.includes(origin)) return outbox;
  return undefined;
};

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
  readOutbox(slot);
  if (!value) return unlinkMissingOk(file.path);
  updateState(file, () =>
    value.admission ? { ...value, contextHash: capturedContextHash() } : value,
  );
}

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

export const carriesCallerContext = (): boolean =>
  Boolean(process.env[HOST_CONTEXT_VARIABLE]?.trim());
