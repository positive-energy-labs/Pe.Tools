import type { PersonRole } from "@pe/host-core";

export type T3PluginAuthResult =
  | { readonly kind: "absent" }
  | { readonly kind: "rejected" }
  | {
      readonly kind: "authenticated";
      readonly role: PersonRole;
      readonly sessionKind?: string;
      readonly pairingId?: string;
    };

export type T3PluginMcpClientAuthResult =
  | { readonly kind: "absent" }
  | { readonly kind: "rejected" }
  | {
      readonly kind: "authenticated";
      readonly label: string;
      readonly access:
        | "read-only"
        | "approval-required"
        | "auto-accept-edits"
        | "auto"
        | "full-access";
      readonly pairingId: string;
      readonly peerLink: boolean;
    };

export interface T3RunRef {
  readonly thread: string;
  readonly turn: string;
}

export interface T3McpSession {
  readonly thread: string;
  readonly turn: string | null;
  readonly stopRequested: boolean;
  readonly ancestors: ReadonlyArray<T3RunRef>;
  readonly initiatingRole: PersonRole;
}

export type T3RunLifecycleEvent =
  | ({ readonly type: "stop-requested" } & T3RunRef)
  | ({ readonly type: "ended"; readonly reason: "completed" | "failed" | "stopped" } & T3RunRef);

export const isLoopbackPeer = (peerAddress: string | undefined): boolean =>
  peerAddress !== undefined && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peerAddress);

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

export const isDirectLoopback = (
  headers: Readonly<Record<string, string | undefined>>,
  peerAddress: string | undefined,
  port: number,
): boolean =>
  isLocalConnection(headers, peerAddress) &&
  headers.host?.trim().toLowerCase() === `127.0.0.1:${port}`;
