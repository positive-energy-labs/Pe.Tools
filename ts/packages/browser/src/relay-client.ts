import { serviceCredentials } from "@pe/host-contracts/node/service-credentials";
import { resolveRuntimeOwner } from "@pe/runtime/runtime-owner";
import { BrowserError } from "./errors.ts";
import type { SessionInfo } from "./session.ts";

/**
 * Discover a running Pe.Host browser relay on loopback (`PE_BROWSER_RELAY_URL` override for tests,
 * or the live Pe.Host service receipt). Returns null when no host is running—@pe/browser always
 * works standalone over direct CDP without Pe.Host.
 */
export function discoverRelayBaseUrl(): string | null {
  const override = process.env.PE_BROWSER_RELAY_URL?.trim();
  if (override) return override.replace(/\/+$/, "");
  try {
    const owner = resolveRuntimeOwner();
    const live = serviceCredentials.discoverServiceSync(owner.rootPath, owner.serviceName);
    if (!live?.port) return null;
    return `http://127.0.0.1:${live.port}`;
  } catch {
    return null;
  }
}

async function relayFetch<T>(
  baseUrl: string,
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<T> {
  const timeoutMs = init?.timeoutMs ?? 30_000;
  const headers = new Headers(init?.headers);
  headers.set("accept", "application/json");
  if (init?.body) headers.set("content-type", "application/json");
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers,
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
        endpoint: `${baseUrl}${path}`,
        outcome: "rejected",
        data: { status: response.status, ...(typeof err?.data === "object" ? err.data : {}) },
      },
    );
  }
  return parsed as T;
}

export async function relayListSessions(baseUrl: string): Promise<SessionInfo[]> {
  try {
    const result = await relayFetch<{ sessions: SessionInfo[] }>(baseUrl, "/pe/browser/sessions", {
      timeoutMs: 3_000,
    });
    return Array.isArray(result?.sessions) ? result.sessions : [];
  } catch {
    return [];
  }
}

export async function relayLaunch(
  baseUrl: string,
  body: Record<string, unknown>,
  timeoutMs?: number,
): Promise<SessionInfo> {
  return relayFetch<SessionInfo>(baseUrl, "/pe/browser/launch", {
    method: "POST",
    body: JSON.stringify(body),
    timeoutMs: timeoutMs ?? 30_000,
  });
}

export async function relayAttach(
  baseUrl: string,
  body: Record<string, unknown>,
  timeoutMs?: number,
): Promise<SessionInfo> {
  return relayFetch<SessionInfo>(baseUrl, "/pe/browser/attach", {
    method: "POST",
    body: JSON.stringify(body),
    timeoutMs: timeoutMs ?? 60_000,
  });
}

export async function relayClose(baseUrl: string, id: string): Promise<void> {
  await relayFetch<unknown>(baseUrl, `/pe/browser/sessions/${encodeURIComponent(id)}`, {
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

/**
 * Only return true when we proved the relay refused or could not accept the connection BEFORE
 * dispatching the request. Timeouts, mid-flight disconnects, or HTTP errors MUST NOT fall back to
 * launching a second browser directly.
 */
export function isHostUnavailableError(error: unknown): boolean {
  if (error instanceof BrowserError) return false;
  const code = errorCodeOf(error);
  return code !== undefined && PRE_DISPATCH_CODES.has(code);
}
