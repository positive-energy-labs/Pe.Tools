import type { PersonRole } from "@pe/host-core";

/**
 * T3's verdict on a request's own T3 credential (`T3PluginHost.authenticateRequest`). `rejected`
 * is a credential T3 refused and is never read as `absent`, the local person on the loopback.
 * Roles: `owner` (desktop bootstrap or administrative pairing), `client` (any other pairing:
 * read-only on Pe), `guest` (Guest Share: refused everywhere on Pe). Pea is not a browser role:
 * it is a T3 thread bearer at `/pe/mcp`, resolved by `T3PluginHost.resolveMcpSession`.
 */
export type T3PluginAuthResult =
  | { readonly kind: "absent" }
  | { readonly kind: "rejected" }
  | {
      readonly kind: "authenticated";
      readonly role: PersonRole;
      readonly sessionKind?: string;
    };

export interface T3RunRef {
  readonly thread: string;
  readonly turn: string;
}

/** What a T3 per-thread MCP bearer names right now (`T3PluginHost.resolveMcpSession`). */
export interface T3McpSession {
  readonly thread: string;
  /** The thread's live turn (or bearer's pinned turn); null between turns. */
  readonly turn: string | null;
  readonly stopRequested: boolean;
  /** Live turns of the subagent ancestors, nearest first; the last is the root run. */
  readonly ancestors: ReadonlyArray<T3RunRef>;
  /** Who initiated this turn. Only `owner` retains Pea write authority; `client` stays read-only; `guest` is refused. */
  readonly initiatingRole: PersonRole;
  /** p3 attests the initiating owner for this live call only. Says nothing about who can read the thread. */
  readonly initiatingLocalOwner?: true;
}

export type T3RunLifecycleEvent =
  | ({ readonly type: "stop-requested" } & T3RunRef)
  | ({ readonly type: "ended"; readonly reason: "completed" | "failed" | "stopped" } & T3RunRef);

const isLoopbackPeer = (peerAddress: string | undefined): boolean =>
  peerAddress !== undefined && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peerAddress);

/** Any header a proxy, tunnel or Tailscale Serve adds: such a request is never the local person. */
const FORWARDING_HEADERS = new Set(["forwarded", "via", "x-real-ip"]);
const FORWARDING_PREFIXES = ["x-forwarded-", "tailscale-user-"];

const hasForwardingHeaders = (headers: Readonly<Record<string, string | undefined>>): boolean =>
  Object.entries(headers).some(([key, value]) => {
    const name = key.toLowerCase();
    return (
      value !== undefined &&
      (FORWARDING_HEADERS.has(name) || FORWARDING_PREFIXES.some((p) => name.startsWith(p)))
    );
  });

export const isLocalConnection = (
  headers: Readonly<Record<string, string | undefined>>,
  peerAddress: string | undefined,
): boolean => isLoopbackPeer(peerAddress) && !hasForwardingHeaders(headers);

/**
 * The one local-person predicate (Pe's sign-in door and every role check): a loopback peer, no
 * forwarding header, and Host exactly `127.0.0.1:<port>`. A rebinding name or `localhost` is not it.
 */
export const isDirectLoopback = (
  headers: Readonly<Record<string, string | undefined>>,
  peerAddress: string | undefined,
  port: number,
): boolean =>
  isLocalConnection(headers, peerAddress) &&
  headers.host?.trim().toLowerCase() === `127.0.0.1:${port}`;
