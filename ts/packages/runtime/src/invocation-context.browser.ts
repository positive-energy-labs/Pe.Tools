/// <reference lib="dom" />
/// <reference types="vite-plus/client" />
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import type { ActionAdmission, Caller, CapabilityActRequest } from "@pe/host-contracts/agent";
export type InvocationRecord = { id: string; admission?: ActionAdmission; sentAt?: string };
export type CliDoOutboxRecord = {
  readonly actionId: string;
  readonly firstSentAt: string;
  readonly request: CapabilityActRequest;
  readonly contextHash: string;
};

export type RequestPrincipal =
  | { readonly kind: "local" }
  | { readonly kind: "tailnet"; readonly login: string; readonly authority: string };

export interface InvocationContext {
  readonly hostBaseUrl?: string;
  readonly signal?: AbortSignal;
  readonly beforeTool?: (name: string) => Promise<void>;
  readonly principal?: RequestPrincipal;
  /** The host-minted caller of the request this context serves (host side only). */
  readonly caller?: Caller;
  readonly device?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly admissions?: Map<string, InvocationRecord>;
  readonly running?: Map<string, string>;
}

// Frozen into the served page's module graph by the web build, like `host/runtime.ts`.
const serviceName = import.meta.env.PE_RUNTIME_SERVICE;

// Browser clients already have a single user and same-origin transport, with no ambient tool scope.
export const invocationContext = (): InvocationContext | undefined => undefined;
export const carriesCallerContext = (): boolean => false;

export function readOutbox(slot: string): InvocationRecord | undefined {
  const raw = localStorage.getItem(slot);
  return raw ? (JSON.parse(raw) as InvocationRecord) : undefined;
}
export function writeOutbox(slot: string, value?: InvocationRecord): void {
  if (value) localStorage.setItem(slot, JSON.stringify(value));
  else localStorage.removeItem(slot);
}
const doSlot = (base: string, id: string) => `pe-do-outbox:${base.replace(/\/+$/, "")}:${id}`;
export const readDoOutbox = (base: string, id: string): CliDoOutboxRecord | undefined =>
  ((r) => (r ? (JSON.parse(r) as CliDoOutboxRecord) : undefined))(
    localStorage.getItem(doSlot(base, id)),
  );
export const claimDoOutbox = (
  base: string,
  id: string,
  value: Omit<CliDoOutboxRecord, "contextHash">,
): { readonly claimed: boolean; readonly record: CliDoOutboxRecord } => {
  const existing = readDoOutbox(base, id);
  if (existing) return { claimed: false, record: existing };
  const record = { ...value, contextHash: "browser" };
  localStorage.setItem(doSlot(base, id), JSON.stringify(record));
  return { claimed: true, record };
};
export const clearDoOutbox = (base: string, id: string, firstSentAt: string): void => {
  if (readDoOutbox(base, id)?.firstSentAt === firstSentAt)
    localStorage.removeItem(doSlot(base, id));
};

/**
 * The page's own origin only, carrying the runtime owner the host's identity gate requires of
 * every browser API call (and without which the host cannot read a request as the web app's).
 */
export const contextFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (!serviceName || url.origin !== location.origin) return globalThis.fetch(input, init);
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  headers.set(HOST_RUNTIME_SERVICE_HEADER, serviceName);
  return globalThis.fetch(input, { ...init, headers });
};
