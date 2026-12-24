import { reveal, type Secret } from "@pe/host-contracts/credential-read";
import { serviceCredentials } from "@pe/host-contracts/node/service-credentials";
import { resolveRuntimeOwner } from "@pe/runtime/runtime-owner";
import { connectCdp, type CdpClient } from "./cdp.ts";
import { BrowserError } from "./errors.ts";
import type { SessionInfo } from "./session.ts";

export interface Relay {
  readonly port: number;
  readonly token: Secret;
}

export function discoverRelay(): Relay | null {
  try {
    const owner = resolveRuntimeOwner();
    const live = serviceCredentials.discoverServiceSync(owner.rootPath, owner.serviceName);
    return live?.port ? { port: live.port, token: live.token } : null;
  } catch {
    return null;
  }
}

function serviceHeaders({ port, token }: Relay): Record<string, string> {
  const live = discoverRelay();
  if (live?.port !== port || live.token !== token)
    throw new BrowserError(
      "HostUnavailable",
      "The Pe.Host that held this browser session has stopped or restarted. List sessions to find the browser again.",
      { outcome: "not-sent" },
    );
  return { "x-pe-service-token": reveal(token) };
}

export function relayConnect(relay: Relay, id: string, timeoutMs: number): Promise<CdpClient> {
  return connectCdp(`ws://127.0.0.1:${relay.port}/pe/browser/ws/${encodeURIComponent(id)}`, {
    timeoutMs,
    headers: serviceHeaders(relay),
  });
}

async function relayFetch<T>(
  relay: Relay,
  path: string,
  { timeoutMs = 30_000, ...init }: Pick<RequestInit, "method" | "body"> & { timeoutMs?: number },
): Promise<T> {
  const endpoint = `http://127.0.0.1:${relay.port}${path}`;
  const response = await fetch(endpoint, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      ...serviceHeaders(relay),
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const err = parsed as { code?: string; message?: string; data?: unknown } | null;
    throw new BrowserError(
      err?.code ?? "RelayError",
      err?.message ?? `Pe.Host browser relay returned HTTP ${response.status}`,
      {
        endpoint,
        outcome: "rejected",
        data: { status: response.status, ...(typeof err?.data === "object" ? err.data : {}) },
      },
    );
  }
  return parsed as T;
}

export async function relayListSessions(relay: Relay): Promise<SessionInfo[]> {
  try {
    const result = await relayFetch<{ sessions: SessionInfo[] }>(relay, "/pe/browser/sessions", {
      timeoutMs: 3_000,
    });
    return Array.isArray(result?.sessions) ? result.sessions : [];
  } catch {
    return [];
  }
}

export async function relayLaunch(
  relay: Relay,
  body: Record<string, unknown>,
  timeoutMs?: number,
): Promise<SessionInfo> {
  return relayFetch<SessionInfo>(relay, "/pe/browser/launch", {
    method: "POST",
    body: JSON.stringify(body),
    timeoutMs: timeoutMs ?? 30_000,
  });
}

export async function relayAttach(
  relay: Relay,
  body: Record<string, unknown>,
  timeoutMs?: number,
): Promise<SessionInfo> {
  return relayFetch<SessionInfo>(relay, "/pe/browser/attach", {
    method: "POST",
    body: JSON.stringify(body),
    timeoutMs: (timeoutMs ?? 60_000) + 5_000,
  });
}

export async function relayClose(relay: Relay, id: string): Promise<void> {
  await relayFetch<unknown>(relay, `/pe/browser/sessions/${encodeURIComponent(id)}`, {
    method: "DELETE",
    timeoutMs: 15_000,
  });
}

const PRE_DISPATCH_CODES = new Set([
  "ECONNREFUSED",
  "ENOENT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const cause = (error as { cause?: unknown }).cause;
  return cause && cause !== error ? errorCodeOf(cause) : undefined;
}

export function isHostUnavailableError(error: unknown): boolean {
  if (error instanceof BrowserError) return error.code === "HostUnavailable";
  const code = errorCodeOf(error);
  return code !== undefined && PRE_DISPATCH_CODES.has(code);
}
