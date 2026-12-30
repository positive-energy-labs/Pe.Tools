/// <reference lib="dom" />
/// <reference types="vite-plus/client" />
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import type { ActionAdmission } from "@pe/host-contracts/agent";
export type InvocationRecord = { id: string; admission?: ActionAdmission; sentAt?: string };
const serviceName = import.meta.env.PE_RUNTIME_SERVICE;

export const carriesCallerContext = (): boolean => false;

export function readOutbox(slot: string): InvocationRecord | undefined {
  const raw = localStorage.getItem(slot);
  return raw ? (JSON.parse(raw) as InvocationRecord) : undefined;
}
export function writeOutbox(slot: string, value?: InvocationRecord): void {
  if (value) localStorage.setItem(slot, JSON.stringify(value));
  else localStorage.removeItem(slot);
}
export const contextFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (!serviceName || url.origin !== location.origin) return globalThis.fetch(input, init);
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  headers.set(HOST_RUNTIME_SERVICE_HEADER, serviceName);
  return globalThis.fetch(input, { ...init, headers });
};
